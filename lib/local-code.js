'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { gitWithoutFilters, gitError, shortReason, runUnderProfile, which, inWritable } = require('./run');
const { promptBytes, OUTPUT_RESERVE } = require('./roster');
const { privateMatchPath } = require('./hub/artifacts');
const { secretName } = require('./secret-check');
const { sbplString } = require('./agents');

const WIN_RESERVED = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

function noRetry(message) {
  return Object.assign(new Error(message), { noRetry: true });
}

// The name comes from the draft. brief leaves it out until the guard has passed.
function named(message, name) {
  return Object.assign(new Error(message + ' ' + name), { brief: message.replace(/:$/, '') + ' a file of the diff.' });
}

function cleanGitError(err, fallback) {
  const lines = String(err || '').split(/\r?\n/)
    .filter(line => line && !/^git: error: couldn't create cache file /.test(line));
  return lines.join('\n') || fallback;
}

// Replacement objects are off, so what is read, reviewed and tested is what the commit really holds.
async function git(top, args, input, what = 'git ' + args[0] + ' failed', env) {
  const result = await gitWithoutFilters(args, top, input, { GIT_NO_REPLACE_OBJECTS: '1', ...env });
  if (result.code !== 0) throw gitError(what, cleanGitError(result.err, 'exit ' + result.code));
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
  if (!name || name.startsWith('/') || name.endsWith('/') || name.includes('\\')) throw named('Unsafe path', name);
  for (const part of name.split('/')) {
    if (!/^[\w.@+ -]+$/.test(part) || part !== part.trim() || part.endsWith('.') ||
        /^(?:\.{1,2}|\.git|\.gitmodules|\.gitattributes|git~1)$/i.test(part) || WIN_RESERVED.test(part)) {
      throw named('Unsafe path', name);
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
    if (mode && !/^100(644|755)$/.test(mode)) throw named('Link or submodule', relative);
    if (!stat) continue;
    if (relative === name ? !stat.isFile() || !mode || stat.nlink !== 1 : !stat.isDirectory() || fs.existsSync(path.join(file, '.git'))) {
      throw named('Unsafe target', relative);
    }
  }
  return file;
}

// Check base settings before using them in the confined npm run. A line such as
// //registry.example/:_authToken=${NPM_TOKEN} only names a variable, and the run gets no such variable.
function checkSettings(settings) {
  const text = settings.split(/\r?\n/)
    .filter(line => !/^[^=]*=[ \t]*(["']?)\$\{[A-Za-z_]\w*\??\}\1[ \t]*$/.test(line) || /:\/\/[^/\s]+@/.test(line)).join('\n');
  if (/(?:_auth|password|token|username|keyfile|certfile|secret|:\/\/[^/\s]+@)/i.test(text)) {
    throw noRetry('Private npm settings refused');
  }
}

const DIFF_HEADER = /^(?:--- |\+\+\+ |@@ |diff --git |GIT binary patch)/m;

function parse(text, allowed) {
  if (!validText(text)) throw new Error('Expected UTF-8 text');
  const parts = text.replaceAll('\r\n', '\n').split('```');
  if (parts.length !== 3 || !parts[1].startsWith('diff\n') || !parts[1].endsWith('\n') ||
      (parts[0] && !parts[0].endsWith('\n')) || (parts[2] && !parts[2].startsWith('\n')) ||
      DIFF_HEADER.test(parts[0] + '\n' + parts[2])) {
    throw new Error('Expected edit blocks or one fenced diff');
  }
  return { ...parseDiff(parts[1].slice(5), allowed), explanation: (parts[0] + parts[2]).trim() };
}

function checkName(name, allowed) {
  safePathName(name);
  if (!allowed(name)) throw named('Outside --write-scope:', name);
  if (path.basename(name).toLowerCase() === '.npmrc') throw noRetry('Changes to .npmrc are refused');
  if (privateMatchPath(name)) throw new Error('Private or generated target refused');
}

// Consume every line, including hunk counts. Never pass unparsed Git metadata to apply.
function parseDiff(diff, allowed) {
  const lines = diff.slice(0, -1).split('\n'), files = [], seen = new Set();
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
    if (seen.has(lower)) throw named('Duplicate target', name);
    checkName(name, allowed);
    seen.add(lower);
    files.push(name);
    let edits = 0;
    do {
      const hunk = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@(?: .*)?$/.exec(lines[i++]);
      if (!hunk) throw named('Invalid hunk for', name);
      let a = Number(hunk[1] ?? 1), b = Number(hunk[2] ?? 1), hunkEdits = 0;
      while (a || b) {
        const sign = lines[i++]?.[0];
        if (!sign || !' +-'.includes(sign) || (sign !== '+' && --a < 0) || (sign !== '-' && --b < 0)) throw named('Bad hunk counts for', name);
        if (sign !== ' ') hunkEdits++;
        if (lines[i] === '\\ No newline at end of file') i++;
      }
      if (!hunkEdits) throw named('Empty hunk for', name);
      edits += hunkEdits;
    } while (lines[i]?.startsWith('@@ '));
    if (!edits) throw named('No changes for', name);
  }
  if (!files.length) throw new Error('Expected one fenced diff');
  return { diff, files };
}

const SEARCH = /^<<<<<<< SEARCH[ \t]*$/, DIVIDER = /^=======[ \t]*$/, REPLACE = /^>>>>>>> REPLACE[ \t]*$/;
const FENCE = /^```[\w.+-]*[ \t]*$/;

// Returns null when the reply has no edit block. Errors never quote the draft.
function parseBlocks(text) {
  if (!validText(text)) throw new Error('Expected UTF-8 text');
  const lines = text.replaceAll('\r\n', '\n').split('\n');
  if (!lines.some(line => SEARCH.test(line))) return null;
  if (lines.some(line => line.includes('\r'))) throw new Error('Edit blocks must not contain a lone carriage return');
  const blocks = [], outside = [];
  let gap = [], block = null, part = 'search'; // gap: the lines since the last block
  for (const line of lines) {
    const marker = [SEARCH, DIVIDER, REPLACE].find(value => value.test(line));
    if (!marker) {
      (block ? block[part] : gap).push(line);
      continue;
    }
    const label = 'Block ' + (blocks.length + 1);
    if (!block && marker === SEARCH) {
      if (FENCE.test(gap.at(-1) ?? '')) gap.pop();
      const name = (gap.pop() ?? '').trimEnd();
      if (!name || FENCE.test(name)) throw new Error(label + ' needs its path alone on the line above it');
      outside.push(...gap);
      block = { path: name, search: [], replace: [] };
      part = 'search';
    } else if (block && part === 'search' && marker === DIVIDER) part = 'replace';
    else if (block && part === 'replace' && marker === REPLACE) {
      blocks.push(block);
      block = null;
      gap = [];
    } else throw new Error(label + ': a marker line is out of order');
  }
  if (block) throw new Error(`Block ${blocks.length + 1} is not finished`);
  const explanation = [...outside, ...gap].filter(line => !FENCE.test(line)).join('\n');
  if (DIFF_HEADER.test(explanation)) throw new Error('Use edit blocks or one diff, not both');
  return { blocks, explanation: explanation.trim() };
}

// Compares whole lines. All blocks of a file refer to its original text. readBase returns null for a new file.
function applyBlocks(blocks, readBase) {
  const files = new Map();
  for (const [i, { path: name, search, replace }] of blocks.entries()) {
    const label = `Block ${i + 1}: `;
    if (!files.has(name)) {
      const before = readBase(name), eol = before?.includes('\r\n') ? '\r\n' : '\n';
      if (before !== null && (/\r(?!\n)/.test(before) || (eol === '\r\n' && /(?<!\r)\n/.test(before)))) {
        throw named(label + 'mixed line endings in', name);
      }
      const lines = (before ?? '').split(eol), end = lines.at(-1) ? '' : eol;
      if (end) lines.pop();
      files.set(name, { before, eol, end, lines, edits: [] });
    }
    const { before, lines, edits } = files.get(name);
    // Blank lines are an empty SEARCH only for a new file.
    if (!search.length || (before === null && search.every(line => !line.trim()))) {
      if (before !== null || edits.length) throw named(label + 'an empty SEARCH needs a new path, but there is already', name);
      if (!replace.length) throw named(label + 'REPLACE must not be empty for the new file', name);
      edits.push({ from: 0, to: 0, replace });
      continue;
    }
    if (before === null) throw named(label + 'SEARCH needs an existing file, but there is no', name);
    const found = [];
    for (let at = 0; at + search.length <= lines.length; at++) {
      if (search.every((line, k) => line === lines[at + k])) found.push(at);
    }
    if (found.length !== 1) throw named(`${label}the SEARCH text must occur exactly once, but occurs ${found.length} times in`, name);
    if (search.length === replace.length && search.every((line, k) => line === replace[k])) throw named(label + 'changes nothing in', name);
    const from = found[0], to = from + search.length;
    if (edits.some(edit => from < edit.to && edit.from < to)) throw named(label + 'overlaps another block in', name);
    edits.push({ from, to, replace, label });
  }
  return new Map([...files].map(([name, { before, eol, end, lines, edits }]) => {
    let result = [], at = 0;
    for (const edit of edits.sort((a, b) => a.from - b.from)) {
      result = result.concat(lines.slice(at, edit.from), edit.replace);
      at = edit.to;
    }
    result = result.concat(lines.slice(at));
    // An empty last line would be written as a final line break that the file did not have.
    if (before !== null && !end && result.length > 1 && !result.at(-1)) {
      throw named(edits.at(-1).label + 'this would add a final line break, so return one fenced diff block for', name);
    }
    return [name, { before, after: result.length ? result.join(eol) + end : '' }];
  }));
}

// Git compares two fixed file names, so no path of the draft is used on disk. spar writes the headers itself.
async function diffOfBlocks(files) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'spar-blocks-')));
  try {
    await git(dir, ['init', '-q', '--template=']);
    let diff = '';
    for (const [name, { before, after }] of files) {
      fs.writeFileSync(path.join(dir, 'old'), before ?? '');
      fs.writeFileSync(path.join(dir, 'new'), after);
      const r = await gitWithoutFilters(['-c', 'core.autocrlf=false', 'diff', '--no-index', '--no-color', '--no-ext-diff',
        '--no-textconv', '--text', '--unified=3', '--', 'old', 'new'], dir);
      if (r.code === 0) throw named('No changes for', name);
      const at = r.raw.indexOf('\n@@ ');
      // Exit code 1 means that the files differ.
      if (r.code !== 1 || at < 0) throw gitError('git could not compare the edit', cleanGitError(r.err, 'exit ' + r.code));
      // Git can cut the text after the second @@ in the middle of a character, so leave that text out.
      const hunks = r.raw.slice(at + 1).split('\n').map(line => line.replace(/^(@@ .*? @@)[^]*$/, '$1')).join('\n');
      diff += `diff --git a/${name} b/${name}\n` + (before === null ? 'new file mode 100644\n--- /dev/null\n' : `--- a/${name}\n`) +
        `+++ b/${name}\n` + hunks;
    }
    return diff;
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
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
async function baseRunner(top, base, index, writer) {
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
  const message = 'spar found no npm test script here, and ' + (writer.proposesCode ? writer.name : 'local players') + ' can only code in npm repos for now.';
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
      let parsed;
      // The error of JSON.parse quotes the text, which comes from the draft.
      try { parsed = JSON.parse(patched.toString()); } catch { /* Refused below. */ }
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
      throw Object.assign(new Error('Sandboxed ' + tests), { tests,
        printed: { text: result.stdout + '\n' + result.stderr, places: [[dir, ''], [scratch, '[temp]']] } });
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

// No source line starts with a marker, because the pre-commit hook takes that for a merge conflict.
const FORMAT = `Return edit blocks, one per change, exactly like this:
path/to/file\n<<<<<<< SEARCH\nold lines\n=======\nnew lines\n>>>>>>> REPLACE
Put the path alone on the line above each block. Copy whole old lines exactly. They must occur exactly once in the file, so include more lines if needed. Blocks must not overlap. An empty SEARCH creates a new file. To delete a file, change its final line break or edit text with such a marker line, return exactly one fenced \`\`\`diff block with a unified diff instead, --- a/path and +++ b/path, no prose inside. Never mix both. Explain outside. No tools.
`;

async function snapshot(top, allowed, writer, task) {
  const base = (await git(top, ['rev-parse', 'HEAD'])).out;
  const index = new Map();
  for (const item of (await git(top, ['ls-tree', '-r', '-z', base])).raw.split('\0').filter(Boolean)) {
    index.set(item.slice(item.indexOf('\t') + 1), item.slice(0, 6));
  }
  const runner = await baseRunner(top, base, index, writer);
  const initial = await indexEntries(top);
  function checkedTarget(name, entries, modes, root = top) {
    const file = target(root, name, index);
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    const entry = entries.get(name);
    // ls-files -v uses lowercase for assume-unchanged and S for skip-worktree.
    const safe = index.has(name)
      ? entry?.startsWith('H ' + index.get(name) + ' ') && stat && [0o644, 0o755].includes(stat.mode & 0o7777)
      : !entry && !stat;
    const unsafe = () => Object.assign(named('Unsafe target', name), { noRetry: true });
    if (!safe || entry !== initial.get(name)) throw unsafe();
    // stat.mode includes the file type and all special permission bits.
    if (modes) {
      if (modes.has(name) && modes.get(name) !== stat?.mode) throw unsafe();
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
  // Grok's prompt leaves this computer, so more names stay out of it. The owner is told which.
  const held = writer.refusesSecrets ? [...index.keys()].filter(name => allowed(name) && secretName(name)) : [];
  const names = visible.filter(name => allowed(name) && !held.includes(name)).sort((a, b) => Number(task.includes(b)) - Number(task.includes(a)));
  const hidden = [...index.keys()].filter(allowed).length - names.length;
  // shown: collects what the prompt takes from files, for the check before it is sent.
  const prompt = (request, repair, shown = []) => {
    if (writer.proposesCode) {
      const room = 3 * (writer.context_tokens - 2 * OUTPUT_RESERVE) - promptBytes();
      const text = require('./code-prompt').codePrompt({ task: request, repair, names, hidden, room, shown,
        read: (name, bytes) => readRegularFile(checkedTarget(name, initial), bytes) });
      if (text === null) throw noRetry('The code prompt is too long for ' + writer.name);
      return text;
    }
    const prefix = request + '\n' + repair + '\n' + FORMAT;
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
      shown.push({ name, text: sample.bytes.toString() });
      if (Buffer.byteLength(content) > room) return result + Buffer.from(content).subarray(0, Math.max(0, room - 3)).toString() + note;
      room -= Buffer.byteLength(content);
      result += content;
    }
    return result;
  };
  async function fresh(env) {
    if ((await git(top, ['rev-parse', 'HEAD'])).out !== base ||
        (await git(top, ['status', '--porcelain', '--ignore-submodules=dirty'], undefined, undefined, env)).out) throw noRetry('Stale base content');
  }
  // A held file was not shown, so editing it would confirm a guess about its contents.
  function notHeld(names) {
    for (const name of names) if (held.includes(name)) throw named('Not shown to ' + writer.name + ', so it cannot be changed:', name);
  }
  // Check every path before reading any file. The diff that Git builds then passes the same checks as one from the writer.
  async function readProposal(text) {
    const reply = parseBlocks(text);
    if (!reply) {
      const parsed = parse(text, allowed);
      notHeld(parsed.files);
      return parsed;
    }
    for (const block of reply.blocks) checkName(block.path, allowed);
    notHeld(reply.blocks.map(block => block.path));
    await fresh();
    const entries = await indexEntries(top);
    const files = applyBlocks(reply.blocks, name => {
      const file = checkedTarget(name, entries);
      if (!index.has(name)) return null;
      const base = readRegularFile(file).toString('utf8');
      if (!validText(base)) throw named('Binary or invalid UTF-8:', name);
      return base;
    });
    return { ...parseDiff(await diffOfBlocks(files), allowed), explanation: reply.explanation };
  }
  async function stage(text, say) {
    const proposal = { ...await readProposal(text), baseModes: new Map() };
    const entries = await indexEntries(top);
    for (const name of proposal.files) {
      checkedTarget(name, entries, proposal.baseModes);
    }
    say(proposal.diff.replaceAll('\r\n', '\n').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g,
      ch => (ch > '\xff' ? '\\u' : '\\x') + ch.charCodeAt(0).toString(16).padStart(ch > '\xff' ? 4 : 2, '0')), 'diff');
    for (const name of proposal.files) {
      const file = target(top, name, index);
      if (index.has(name) && !validText(readRegularFile(file).toString('utf8'))) throw named('Binary or invalid UTF-8:', name);
    }
    say('Write scope passed.', 'scope');
    await fresh();
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'spar-review-')));
    const close = () => fs.rmSync(dir, { recursive: true, force: true });
    try {
      if (visible.length) await git(top, ['checkout-index', '--prefix=' + dir + '/', '-z', '--stdin'], visible.join('\0') + '\0');
      for (const name of proposal.files) {
        if (index.has(name) && !readRegularFile(path.join(dir, name)).equals(readRegularFile(target(top, name, index)))) {
          throw Object.assign(named('Stale base content for', name), { noRetry: true });
        }
      }
      await git(dir, ['init', '-q', '--template=']);
      recheck(proposal, await indexEntries(top), dir);
      const check = await gitWithoutFilters(['apply', '--check', '-'], dir, proposal.diff);
      if (check.code !== 0) {
        const detail = cleanGitError(check.err, 'patch does not apply');
        const error = gitError('Trial apply failed', detail);
        // Report only locations that exist in the base, never text from the patch or Git.
        for (const name of proposal.files) {
          if (!index.has(name)) continue;
          const prefix = 'error: patch failed: ' + name + ':';
          const line = detail.split('\n').find(value => value.startsWith(prefix));
          const number = Number(line?.slice(prefix.length));
          if (!Number.isSafeInteger(number) || number < 1) continue;
          const original = readRegularFile(path.join(dir, name)).toString();
          if (original && number <= original.replace(/\n$/, '').split('\n').length) {
            error.refusalReason = 'patch failed: ' + name + ':' + number;
            break;
          }
        }
        throw error;
      }
      recheck(proposal, await indexEntries(top), dir);
      const context = [], parts = [{ name: 'the diff of ' + proposal.files.join(', '), text: proposal.diff, diff: true }];
      let size = Buffer.byteLength(proposal.diff);
      function capture(label, name, exists) {
        const sample = exists && readRegularFile(path.join(dir, name), 16384);
        const content = sample ? sample.bytes.toString() + (sample.size > sample.bytes.length ? '\n[File text cut]' : '') : '[absent]';
        const section = '\n' + label + ' ' + name + '\n' + content;
        size += Buffer.byteLength(section);
        if (size > 96000) throw noRetry('Proposal exceeds review context limit');
        context.push(section);
        parts.push({ name, text: content, file: true });
      }
      for (const name of proposal.files) capture('Before', name, index.has(name));
      await git(dir, ['apply', '-'], proposal.diff);
      const expected = new Map(), sizes = new Map();
      for (const name of proposal.files) {
        const file = path.join(dir, name);
        const stat = fs.lstatSync(file, { throwIfNoEntry: false });
        if (stat && !stat.isFile()) throw named('Unexpected type for', name);
        capture('After', name, Boolean(stat));
        if (stat) sizes.set(name, BigInt(stat.size));
        expected.set(name, stat ? (await git(top, ['hash-object', '--no-filters', '--', file])).out : null);
      }
      say('Trial apply passed.', 'trial');
      let tests;
      try { tests = runTests(top, dir, runner, say); }
      catch (error) {
        // The copy also holds files such as mcp.json. spar does not know every secret in them, so whole lines count.
        // Only Grok gets what a test printed, for its second try.
        if (writer.proposesCode && error.printed) {
          error.tried = { ...proposal, expected, sizes };
          // When a file cannot be compared, the output is held back and the test's failure stays the reason.
          try {
            error.printed.secretFile = require('./code-prompt').holdsLine(error.printed.text,
              visible.filter(secretName).map(name => readRegularFile(target(top, name, index)).toString()));
          } catch { error.printed.secretFile = true; }
        }
        throw error;
      }
      const configs = proposal.files.filter(name =>
        /^(?:package\.json|(?:gnu)?makefile|cargo\.toml|go\.mod|pyproject\.toml|setup\.cfg|tox\.ini)$/i.test(path.basename(name)) ||
        /test|spec|config|runner|jest|mocha|playwright/i.test(name));
      return { ...proposal, dir, close, expected, sizes, tests, configs, context: context.join('\n'), parts };
    } catch (error) { close(); throw error; }
  }
  // The tree must be the base plus exactly the reviewed content and modes.
  async function checkTree(tree, proposal, env) {
    const changed = (await git(top, ['diff-tree', '-r', '--raw', '--no-abbrev', '--no-renames', '-z', base, tree], undefined, undefined, env)).raw.split('\0');
    if (changed.length !== proposal.files.length * 2 + 1) throw new Error('Staged paths changed');
    for (let i = 0; i < changed.length - 1; i += 2) {
      const [, mode, , blob] = changed[i].split(' ');
      const name = changed[i + 1], expected = proposal.expected.get(name);
      if (expected === undefined || (expected === null ? mode !== '000000' : blob !== expected || mode !== (index.get(name) || '100644'))) {
        throw named('Staged content changed for', name);
      }
    }
  }
  async function publish(proposal, guard, message, branch) {
    await guard();
    // apply --index compares saved file times, so only publish lets status save them: a touched file is no change.
    await fresh({ GIT_OPTIONAL_LOCKS: '1' });
    const entries = await indexEntries(top);
    const before = new Map(), modes = new Map(index);
    // brief goes into the saved history and to chat apps: counts, no names. The error of a file operation has its path.
    const clean = error => {
      if (error.syscall) error.brief ??= `A file of the diff could not be read or written (${error.code}).`;
      return error;
    };
    const createdDirs = new Set();
    try {
      for (const name of proposal.files) {
        before.set(name, fileState(checkedTarget(name, entries, proposal.baseModes)));
        if (!index.has(name)) modes.set(name, '100644');
      }
      await git(top, ['apply', '--index', '--check', '-'], proposal.diff);
      for (const name of proposal.files) {
        for (let dir = path.dirname(path.join(top, name)); dir !== top && !fs.existsSync(dir); dir = path.dirname(dir)) {
          createdDirs.add(dir);
        }
      }
      const current = await indexEntries(top);
      recheck(proposal, current);
    } catch (error) { throw clean(error); }
    function verifyModes() {
      for (const name of proposal.files) {
        const file = target(top, name, modes);
        const expected = proposal.expected.get(name) === null ? undefined : (proposal.baseModes.get(name) ?? 0o100644);
        if (fs.lstatSync(file, { throwIfNoEntry: false })?.mode !== expected) throw named('Mode changed for', name);
      }
    }
    let appliedIndex, proposed;
    const applied = new Map();
    try {
      await git(top, ['apply', '--index', '-'], proposal.diff);
      for (const name of proposal.files) applied.set(name, fileState(target(top, name, modes)));
      appliedIndex = await indexEntries(top);
      await guard();
      verifyModes();
      // Bind publication to the exact tree checked here, including the old HEAD.
      const tree = (await git(top, ['write-tree'])).out;
      await checkTree(tree, proposal);
      verifyModes();
      proposed = (await git(top, ['-c', 'user.name=spar', '-c', 'user.email=spar@localhost', 'commit-tree', tree, '-p', base, '-m', message],
        undefined, 'git could not make the commit')).out;
      await guard();
      verifyModes();
      await git(top, ['update-ref', '--no-deref', 'refs/heads/' + branch, proposed, base]);
      return proposed;
    } catch (error) {
      // Git can report an error after it moved the branch, so the branch itself tells if the commit is on it.
      clean(error);
      const briefWith = note => (error.brief ?? error.message).replace(/\.?$/, '. ') + note;
      const withNote = (note, counted = note) => {
        const refusalReason = shortReason(error).replace(/\.?$/, '. ') + note;
        error.brief = briefWith(counted);
        error.message = error.message.replace(/\.?$/, '. ') + note;
        return Object.assign(error, { noRetry: true, refusalReason });
      };
      const now = await git(top, ['rev-parse', '--verify', 'refs/heads/' + branch]).then(result => result.out, () => null);
      // Exit code 0: the commit is in the branch, also under a later one. 1: it is not. Anything else is no answer.
      const missing = !now || !proposed ? 1 : now === proposed ? 0 :
        (await gitWithoutFilters(['merge-base', '--is-ancestor', proposed, now], top)).code;
      if (now && missing === 0) {
        throw Object.assign(withNote(`The reviewed commit ${proposed.slice(0, 12)} is on the branch ${branch} all the same, ` +
          'so spar kept it and left your index and files as they are.'), { published: proposed });
      }
      // What commits of somebody else changed meanwhile. Those files of the diff are not put back.
      const theirs = !now || missing !== 1 ? null : now === base ? [] :
        await git(top, ['diff-tree', '-r', '--name-only', '--no-renames', '-z', base, now]).then(result => result.raw.split('\0'), () => null);
      if (!theirs) {
        throw withNote(`spar could not read the branch ${branch}, so it put nothing back. ` +
          'The proposed change can still be in your index and files. Check them and the branch before you go on.');
      }
      const kept = proposal.files.filter(name => theirs.includes(name));
      for (const name of kept) before.delete(name);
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
        for (const name of before.keys()) {
          if (restored.get(name) !== entries.get(name)) failures.add('index for ' + name);
        }
      } catch {
        for (const name of before.keys()) failures.add('index for ' + name);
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
      const notes = [], counted = [];
      const note = (text, count = text) => { notes.push(text); counted.push(count); };
      if (now !== base) note(`The branch ${branch} is now at another commit (${now.slice(0, 12)}), without the reviewed change.`);
      if (kept.length) {
        const many = kept.length > 1;
        const also = (what, them) => `Somebody else's commit also changed ${what}, so spar did not touch ${them} in your folder or index. ` +
          'The proposed change can still be there. Check that before you go on.';
        note(also(kept.join(', '), many ? 'these files' : 'this file'), also(`${kept.length} file${many ? 's' : ''} of the diff`, many ? 'them' : 'it'));
      }
      if (failures.size) {
        const count = new Set([...failures].map(name => name.replace(/^index for /, ''))).size;
        note('Rollback failed for ' + [...failures].join(', '), `Rollback failed for ${count} path${count > 1 ? 's' : ''}.`);
        throw withNote(notes.join(' '), counted.join(' '));
      }
      if (now !== base && before.size) note(`spar put ${kept.length ? 'the other files of the diff' : 'your index and files'} back as they were.`);
      throw notes.length ? withNote(notes.join(' '), counted.join(' ')) : error;
    }
  }
  // Commits a reviewed draft without touching this checkout. The tree is built in an index of its own and
  // the commit goes on a new branch. Files, index, HEAD and the current branch stay as they are.
  async function publishAside(proposal, guard, message, branch) {
    const ref = 'refs/heads/' + branch;
    let area, proposed, moving = false;
    try {
      await guard();
      area = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'spar-aside-')));
      const env = { GIT_INDEX_FILE: path.join(area, 'index') };
      await git(top, ['read-tree', base], undefined, undefined, env);
      await git(top, ['apply', '--cached', '-'], proposal.diff, undefined, env);
      const tree = (await git(top, ['write-tree'], undefined, undefined, env)).out;
      await checkTree(tree, proposal, env);
      proposed = (await git(top, ['-c', 'user.name=spar', '-c', 'user.email=spar@localhost', 'commit-tree', tree, '-p', base, '-m', message],
        undefined, 'git could not make the commit', env)).out;
      await guard();
      moving = true;
      // The empty old value means that the branch must not exist yet.
      await git(top, ['update-ref', '--no-deref', ref, proposed, ''], undefined, undefined, env);
      return proposed;
    } catch (error) {
      if (error.syscall) error.brief ??= `spar could not use its staging folder (${error.code}).`;
      if (moving) {
        // Git can report an error after it made the branch, so the branch itself tells.
        const now = await gitWithoutFilters(['for-each-ref', '--format=%(objectname)', ref], top);
        const note = now.code !== 0 ? `spar could not read the branch ${branch}. Check it before you go on.`
          : now.out === proposed ? `The reviewed commit ${proposed.slice(0, 12)} is on the branch ${branch} all the same.` : '';
        if (note) {
          error.brief = (error.brief ?? error.message).replace(/\.?$/, '. ') + note;
          error.message = error.message.replace(/\.?$/, '. ') + note;
        }
        if (now.code === 0 && now.out === proposed) error.published = proposed;
      }
      throw Object.assign(error, { noRetry: true });
    } finally {
      // A leftover folder must not hide the result of the commit.
      try { if (area) fs.rmSync(area, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* it holds only an index */ }
    }
  }
  return { prompt, stage, publish, publishAside, held };
}

module.exports = { snapshot, testProfile, parseBlocks, applyBlocks, diffOfBlocks };
