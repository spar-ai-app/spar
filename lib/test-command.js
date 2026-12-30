'use strict';
// The project's own test command, which a Claude player may run in a code match. spar only reads files
// to find it and never runs project code. The command joins Claude's allowed list, so it runs in the
// same sandbox as every other command, without network.
const fs = require('fs');
const path = require('path');

const MAX_FILE = 1024 * 1024;
const MAX_COMMAND = 200;
// Commas, brackets and stars would change the rule for Claude. Other signs would reach a shell.
const PLAIN = /^[\w@+=:./-]+$/;
// Programs that run whatever they are given: allowing one would be a free shell.
const SHELLS = /^(?:sh|bash|zsh|dash|ksh|fish|csh|tcsh|busybox|cmd|powershell|pwsh|env|eval|exec|source|command|builtin|sudo|doas|su|xargs|nohup|time|timeout|nice|script|find|ssh|osascript|git)$/;
const INTERPRETERS = /^(?:node|python[\d.]*|py|ruby|perl|php|tsx|ts-node)$/;
const PYTHON = /^(?:python[\d.]*|py)$/;
// These start the program named after them, some behind a word such as run.
const DIRECT = /^(?:npx|pnpx|bunx|uvx)$/;
const RUNNERS = /^(?:npm|pnpm|yarn|bun|deno|uv|poetry|pipenv|hatch|pdm|rye)$/;
const STEP = /^(?:run|run-script|exec|x|dlx)$/;
// More words here name more targets or settings, not a test file.
const EXACT = /^(?:g?make|nmake|just|task|rake)$/;
const EVAL = /^(?:-[a-z]*[cep]|--eval|--print|--command|--call)(?:=|$)/;
const TEST_FOLDER = /^(?:tests?|specs?|__tests__)$/i;
// Installed or built files, not the project's own tests.
const NOT_OWN = /^(?:node_modules|vendor|venv|target|dist|build|coverage|testdata|__pycache__)$/;
const MAX_FOLDERS = 2000;
// Far more than the rules have room for.
const MAX_PATHS = 20_000;
// The lists from committedFiles that lack paths because of MAX_PATHS.
const cutPaths = new WeakSet();
// A file in a test folder or with a test name. fileRules decides which of these get a rule.
const POSSIBLE_TEST = /(?:^|\/)(?:(?:tests?|specs?|__tests__)\/|test[^/]*$|[^/]*[._-](?:test|spec)\.[^/]*$)/i;

const program = word => word.split('/').pop().toLowerCase().replace(/\.(?:exe|cmd|bat)$/, '');

// Why these words cannot be allowed, or null.
function problem(words) {
  const unnamed = 'it does not name what to run';
  if (!words.length || words[0].startsWith('-')) return unnamed;
  const name = program(words[0]);
  if (!name || name === '.' || SHELLS.test(name)) return `${words[0]} can run any command`;
  if (DIRECT.test(name)) return problem(words.slice(1));
  if (RUNNERS.test(name)) {
    if (words.length < 2 || words[1].startsWith('-')) return unnamed;
    if (/^(?:eval|repl)$/.test(words[1])) return `${name} ${words[1]} can run any code`;
    // pnpm, yarn and bun also run a program named without a step word.
    return problem(words.slice(STEP.test(words[1]) ? 2 : 1));
  }
  if (!INTERPRETERS.test(name) || (words[1] && !words[1].startsWith('-'))) return null;
  const at = words.indexOf(PYTHON.test(name) ? '-m' : '--test');
  const runsTests = PYTHON.test(name) ? words[at + 1] && !words[at + 1].startsWith('-') : name === 'node';
  if (at > 0 && runsTests && !words.slice(1, name === 'node' ? undefined : at).some(word => EVAL.test(word))) return null;
  return `${name} can run any code without a test file or test module`;
}

// Whether a command can run one test file or folder. If not, nobody has to list the files.
function takesFiles(command) {
  const words = command.split(' ');
  const name = program(words[0]);
  if (EXACT.test(name)) return false;
  // Cargo and Go name a test file by its target or folder.
  if (name === 'cargo') return words[1] === 'test' && !words.includes('--');
  if (name === 'go') return words[1] === 'test';
  if (!INTERPRETERS.test(name) || words[1].startsWith('-')) return true;
  const start = path.posix.dirname(words[1]);
  return words.length === 2 && start.split('/').some(part => TEST_FOLDER.test(part)) && !start.includes('..');
}

// Claude's prefix rules accept arbitrary extra arguments. List exact file commands instead.
// list gives the entries of one folder, from disk or from the committed paths.
// limits.folders is set when the folder limit left folders unread.
function* fileRules(command, list, limits) {
  const words = command.split(' ');
  const name = program(words[0]);
  if (!takesFiles(command)) return;
  if (name === 'cargo') {
    // Cargo names a test file by its target: tests/boat.rs is "--test boat".
    if (!holds(list, 'tests')) return;
    for (const file of list('tests').filter(entry => entry.file).map(entry => entry.name).sort()) {
      if (/^\w[\w-]*\.rs$/.test(file)) yield `Bash(${command} --test ${file.slice(0, -3)})`;
    }
    return;
  }
  if (name === 'go') {
    // One Go test file does not build without its package, so the smallest step is one folder.
    const base = command.replace(/ \.\/\.\.\.$/, '');
    for (const { folder, names } of testFolders(list, '.', limits)) {
      if (names.some(file => file.endsWith('_test.go'))) yield `Bash(${base} ${folder === '.' ? '.' : './' + folder})`;
    }
    return;
  }
  const python = PYTHON.test(name) || name === 'pytest' || words.includes('pytest');
  const script = INTERPRETERS.test(name) && !words[1].startsWith('-');
  const extension = python ? /\.py$/ : /\.[cm]?[jt]sx?$/;
  let prefix = command;
  let start = '.';
  if (script) {
    start = path.posix.dirname(words[1]);
    prefix = words[0];
  } else if (name === 'node' && words[1] === '--test' && words.length === 3 && TEST_FOLDER.test(words[2].replace(/\/$/, ''))) {
    start = words[2];
    prefix = words[0] + ' --test';
  } else if (python) {
    prefix = command.replace(/ unittest discover -s tests?$/, ' unittest');
  } else if (name === 'npm') prefix += ' --';
  if (start !== '.' && !holds(list, start)) return;
  for (const { folder, inside, names } of testFolders(list, start, limits)) {
    for (const file of names) {
      if (!extension.test(file) || (!inside && !/^(?:test|.*[._-](?:test|spec)\.)/i.test(file))) continue;
      yield `Bash(${prefix} ${path.posix.join(folder, file)})`;
    }
  }
}

// The folders from start down, nearest first, with their plain file names. Links are not followed.
function* testFolders(list, start, limits) {
  const queue = [{ folder: start, inside: start !== '.' }];
  for (let at = 0; at < queue.length && at < MAX_FOLDERS; at++) {
    const { folder, inside } = queue[at];
    // pytest reads more arguments from a file when a path starts with @.
    const entries = list(folder).filter(({ name }) => PLAIN.test(name) && !/^[.-]/.test(name) && !(folder === '.' && name.startsWith('@')))
      .sort((a, b) => (a.name < b.name ? -1 : 1));
    for (const entry of entries) {
      if (!entry.folder || NOT_OWN.test(entry.name)) continue;
      queue.push({ folder: path.posix.join(folder, entry.name), inside: inside || TEST_FOLDER.test(entry.name) });
    }
    // Before the yield, because the caller may stop reading at this folder.
    if (at === MAX_FOLDERS - 1 && queue.length > MAX_FOLDERS) limits.folders = true;
    yield { folder, inside, names: entries.filter(entry => entry.file).map(({ name }) => name) };
  }
}

// The entries of a folder on disk. A link is neither a file nor a folder.
const onDisk = dir => folder => {
  try {
    return fs.readdirSync(path.join(dir, folder), { withFileTypes: true })
      .map(entry => ({ name: entry.name, file: entry.isFile(), folder: entry.isDirectory() }));
  } catch { return []; }
};

// The same for a list of committed paths. Git always writes them with forward slashes.
function inCommit(paths) {
  const folders = new Map([['.', new Map()]]);
  for (const file of paths) {
    const parts = file.split('/');
    const last = parts.pop();
    let at = '.';
    for (const name of parts) {
      folders.get(at).set(name, { name, file: false, folder: true });
      at = path.posix.join(at, name);
      if (!folders.has(at)) folders.set(at, new Map());
    }
    folders.get(at).set(last, { name: last, file: true, folder: false });
  }
  return folder => {
    const key = path.posix.join('.', folder).replace(/(.)\/$/, '$1');
    return folders.has(key) ? [...folders.get(key).values()] : [];
  };
}

function holds(list, folder) {
  let at = '.';
  for (const part of folder.split('/').filter(name => name && name !== '.')) {
    if (!list(at).some(entry => entry.folder && entry.name === part)) return false;
    at = path.posix.join(at, part);
  }
  return true;
}

// The regular files below folder ('' for the repo top) in the output of "git ls-tree -r -z".
// Links and submodules have another mode. Only possible test files are kept, up to MAX_PATHS, so a large
// repository costs little on each turn. Files in excluded folders are counted apart: they get a rule only
// when the script itself is in such a folder, and must not crowd out the other tests.
function committedFiles(tree, folder) {
  const lead = folder ? folder + '/' : '';
  const found = [], excluded = [];
  let at = 0, end, cut = false;
  for (; (found.length < MAX_PATHS || excluded.length < MAX_PATHS) && (end = tree.indexOf('\0', at)) !== -1; at = end + 1) {
    const entry = tree.slice(at, end);
    const file = entry.slice(entry.indexOf('\t') + 1);
    if (!/^100\d{3} blob /.test(entry) || !file.startsWith(lead)) continue;
    const name = file.slice(lead.length);
    if (!POSSIBLE_TEST.test(name) || /(?:^|\/)node_modules\//.test(name)) continue;
    // The same folders testFolders passes over.
    const skipped = /^@[^/]*\//.test(name) ||
      name.split('/').slice(0, -1).some(part => NOT_OWN.test(part) || /^[.-]/.test(part) || !PLAIN.test(part));
    const list = skipped ? excluded : found;
    if (list.length < MAX_PATHS) list.push(name);
    else cut = true;
  }
  // With both lists full the loop stops early. A record after that point was not read.
  if (found.length === MAX_PATHS && excluded.length === MAX_PATHS && tree.indexOf('\0', at) !== -1) cut = true;
  const kept = [...found, ...excluded];
  if (cut) cutPaths.add(kept);
  return kept;
}

function directory(dir, folder) {
  try {
    for (const part of folder.split('/')) {
      dir = path.join(dir, part);
      if (!fs.lstatSync(dir).isDirectory()) return false;
    }
    return true;
  } catch { return false; }
}

// One test command as { command, rules }. Throws one plain line when it cannot be allowed.
function parseTestCommand(text, place = '') {
  const words = typeof text === 'string' ? text.split(/[ \t]+/).filter(Boolean) : [];
  const plain = words.length > 0 && words.every(word => PLAIN.test(word) && !word.endsWith(':')) && !words[0].includes('=');
  const command = words.join(' ');
  const reason = !plain ? 'use one plain command without quotes, variables or shell signs'
    : text.length > MAX_COMMAND ? `it is longer than ${MAX_COMMAND} characters` : problem(words);
  if (reason) throw new Error(`--test-command was refused: ${place}${reason}. Name one test command, such as "python3 -m unittest" or "node --test".`);
  return { command, rules: [`Bash(${command})`] };
}

// Every command the owner named, each one once. One that cannot be allowed refuses them all.
function parseTestCommands(named) {
  const texts = [named].flat();
  const commands = texts.map((text, i) => parseTestCommand(text, texts.length > 1 ? `number ${i + 1}: ` : ''));
  return [...new Map(commands.map(item => [item.command, item])).values()];
}

// The text of a regular file, or '' for anything else.
function read(dir, name) {
  try {
    const file = path.join(dir, name);
    const stat = fs.lstatSync(file);
    return stat.isFile() && stat.size <= MAX_FILE ? fs.readFileSync(file, 'utf8') : '';
  } catch { return ''; }
}

function has(dir, name) {
  try { return fs.lstatSync(path.join(dir, name)).isFile(); }
  catch { return false; }
}

function files(dir) {
  try { return fs.readdirSync(dir, { withFileTypes: true }).filter(entry => entry.isFile()).map(entry => entry.name).sort(); }
  catch { return []; }
}

function packageCommands(dir) {
  let manifest;
  try { manifest = JSON.parse(read(dir, 'package.json')); } catch { return []; }
  const scripts = manifest?.scripts;
  if (!scripts || typeof scripts !== 'object') return [];
  // npm writes a placeholder script that only says there is no test.
  const real = key => typeof scripts[key] === 'string' && scripts[key].trim() && !/no test specified/i.test(scripts[key]);
  const script = real('test') ? 'test' : Object.keys(scripts).find(key => /^tests?[:-][\w:-]+$/.test(key) && real(key));
  if (!script) return [];
  const named = /^(npm|pnpm|yarn|bun)@/.exec(typeof manifest.packageManager === 'string' ? manifest.packageManager : '')?.[1];
  const manager = named ?? (has(dir, 'pnpm-lock.yaml') ? 'pnpm' : has(dir, 'yarn.lock') ? 'yarn'
    : has(dir, 'bun.lock') || has(dir, 'bun.lockb') ? 'bun' : 'npm');
  let own = scripts[script].trim();
  // "node --test 'test/*.js' && lint" is not one plain command, but its start is.
  if (!own.split(/\s+/).every(word => PLAIN.test(word))) own = /^node(?:[ \t]+--[\w=./-]+)*?[ \t]+--test(?=\s|$)/.exec(own)?.[0] ?? '';
  return [script === 'test' && manager !== 'bun' ? manager + ' test' : manager + ' run ' + script,
    // The script itself, so one test file can run on its own. Other tools are not on PATH outside npm.
    ...(INTERPRETERS.test(program(own.split(/\s/)[0])) ? [own] : [])];
}

function pythonCommands(dir, platform) {
  const python = platform === 'win32' ? 'python' : 'python3';
  const folders = ['.', 'tests', 'test'].filter(folder => directory(dir, folder));
  const tests = folders.map(folder => ({ folder, names: files(path.join(dir, folder)).filter(name => /^(?:test.*|.*_test)\.py$/.test(name)) }))
    .filter(({ names }) => names.length);
  const pytest = has(dir, 'pytest.ini') || folders.some(folder => has(path.join(dir, folder), 'conftest.py')) ||
    /^\[tool\.pytest\b/m.test(read(dir, 'pyproject.toml')) || /^\[tool:pytest\]/m.test(read(dir, 'setup.cfg')) ||
    /^\[pytest\]/m.test(read(dir, 'tox.ini')) ||
    tests.some(({ folder, names }) => names.slice(0, 20).some(name => /^[ \t]*(?:import|from)[ \t]+pytest\b/m.test(read(path.join(dir, folder), name))));
  if (pytest) return [python + ' -m pytest'];
  // unittest finds a folder by itself only when the folder is a package. Every other one needs its own command.
  const direct = folder => folder === '.' || has(path.join(dir, folder), '__init__.py');
  return [...new Set(tests.filter(({ names }) => names.some(name => name.startsWith('test')))
    .map(({ folder }) => python + ' -m unittest' + (direct(folder) ? '' : ' discover -s ' + folder)))];
}

function makeCommands(dir) {
  const target = ['GNUmakefile', 'makefile', 'Makefile'].some(name => read(dir, name).split(/\r?\n/).some(line => {
    const rule = /^([^\t#=:][^#=:]*):(?!=)/.exec(line);
    return rule !== null && rule[1].trim().split(/\s+/).includes('test');
  }));
  return target ? ['make test'] : [];
}

// Every test command the usual project files name, first folder with one wins.
function findTestCommands(folders, platform = process.platform) {
  for (const dir of folders) {
    const names = [...packageCommands(dir), ...pythonCommands(dir, platform),
      ...(has(dir, 'Cargo.toml') ? ['cargo test'] : []), ...(has(dir, 'go.mod') ? ['go test ./...'] : []), ...makeCommands(dir)];
    const found = [];
    for (const name of new Set(names)) {
      // A script with shell signs still runs through its package manager.
      try { found.push(parseTestCommand(name)); } catch { /* Not one plain command. */ }
    }
    if (found.length) return found;
  }
  return [];
}

const listed = commands => commands.map(({ command }) => '`' + command + '`').join(', ');

// The commands a match allows and the line for the owner. Read once, before any turn, so no player can
// change them.
function chooseTests({ named, folders, platform }) {
  let commands = [];
  let dir;
  for (dir of folders) {
    commands = named === undefined ? findTestCommands([dir], platform) : parseTestCommands(named);
    if (commands.length) break;
  }
  return { commands, dir, needsFiles: commands.some(({ command }) => takesFiles(command)), line: commands.length ? `Test command for Claude: ${listed(commands)}.`
    : 'No test command is allowed for Claude: spar found none in this project. Name one with --test-command "<command>".' };
}

// Whether an npm command already names a test file behind its " -- ". An example would add a second one.
function namesTestFile(command) {
  const words = command.split(' ');
  return program(words[0]) === 'npm' && words.includes('--') && words.slice(words.indexOf('--') + 1)
    .map(word => word.split('=').pop()).some(file => /\.(?:[cm]?[jt]sx?|py)$/.test(file) && POSSIBLE_TEST.test(file));
}

// The rules for Claude and the note for the players. paths are the committed files below the chosen
// folder. Without them the folder on disk is read. A file only adds a way to run a chosen command.
function testRules({ commands, dir }, paths) {
  if (!commands.length) {
    return { rules: [],
      note: 'Tests: spar found no test command in this project, so Claude cannot run its tests in this match. Say plainly which checks could not be run.' };
  }
  const list = paths ? inCommit(paths) : onDisk(dir);
  const rules = new Set(commands.flatMap(item => item.rules));
  // One real example per command, because the form differs per tool.
  const examples = [];
  // Leave room for sandbox settings and the other CLI arguments.
  let remaining = 48000;
  let cut = false;
  // testFolders records here that it left folders out.
  const limits = { folders: false };
  for (const { command } of commands) {
    let shown = namesTestFile(command);
    for (const rule of fileRules(command, list, limits)) {
      remaining -= Buffer.byteLength(rule) + 1;
      if (remaining < 0) {
        cut = true;
        break;
      }
      if (!shown && !rules.has(rule)) {
        examples.push('`' + rule.slice('Bash('.length, -1) + '`');
        shown = true;
      }
      rules.add(rule);
    }
  }
  const filesNote = examples.length ? `, whole or for ${cut ? 'some committed test files' : 'one existing test file'}, such as ${examples.join(', ')}` : '';
  const sameForm = examples.length ? `, or the same form for ${cut ? 'some committed test files' : 'another committed test file'},` : '';
  // Each limit that left test files out, also when the note shows no example.
  const warnings = [];
  if (cutPaths.has(paths) && commands.some(({ command }) => takesFiles(command))) {
    warnings.push(' spar stopped keeping test file paths because it reached the path limit.');
  }
  if (limits.folders) warnings.push(' spar stopped looking for test files because it reached the folder limit.');
  if (cut) warnings.push(' spar stopped listing test commands because the list reached its size limit.');
  return { rules: [...rules],
    note: `Tests: Claude may run ${listed(commands)} in this match${filesNote}. Run it as one plain command without cd, pipes or variables. ` +
      `Only these exact lines${sameForm} are allowed. Any other flag, argument or test command is refused. ` +
      'If a check needs another line, name that line in your answer, so the user can allow it with --test-command, repeating it for every line to keep.' +
      warnings.join('') };
}

// Both steps at once, from the folder on disk.
function matchTests(options) {
  const chosen = chooseTests(options);
  return { line: chosen.line, ...testRules(chosen) };
}

module.exports = { chooseTests, committedFiles, findTestCommands, matchTests, parseTestCommand, parseTestCommands, testRules };
