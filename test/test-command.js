'use strict';

// The project's own test command in a code match: how spar finds it, what the owner may name, and what
// Claude's launch and both players get. Made-up projects only. No project code runs.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

module.exports = function testTestCommand({ run, ok, parseCall, CODE_OK }) {
  const { chooseTests, committedFiles, findTestCommands, matchTests, parseTestCommand, testRules } = require('../lib/test-command');
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'spar-test-command-')));
  let count = 0;
  const project = files => {
    const dir = path.join(root, 'blue-lake-' + ++count);
    fs.mkdirSync(dir);
    for (const [name, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
      fs.writeFileSync(path.join(dir, name), text);
    }
    return dir;
  };
  const script = (test, more) => ({ 'package.json': JSON.stringify({ scripts: { test }, ...more }) });
  const found = (files, platform = 'darwin') => findTestCommands([project(files)], platform).map(({ command }) => command);
  try {
    for (const [files, expected] of [
      [script('jest'), ['npm test']],
      [{ ...script('jest'), 'pnpm-lock.yaml': '' }, ['pnpm test']],
      [{ ...script('jest'), 'yarn.lock': '' }, ['yarn test']],
      [script('vitest', { packageManager: 'bun@1.2.0' }), ['bun run test']],
      [script('node test/all.js'), ['npm test', 'node test/all.js']],
      [script("node --test 'test/*.js' && echo done"), ['npm test', 'node --test']],
      [{ 'package.json': '{"scripts":{"test:unit":"mocha"}}' }, ['npm run test:unit']],
      [script('echo "Error: no test specified" && exit 1'), []],
      [{ 'package.json': 'not json' }, []],
      [{ 'package.json': '{"scripts":{"test":["jest"]}}' }, []],
      [{ 'tests/__init__.py': '', 'tests/test_lake.py': 'import unittest\n' }, ['python3 -m unittest']],
      [{ 'tests/test_lake.py': 'import unittest\n' }, ['python3 -m unittest discover -s tests']],
      [{ 'test_lake.py': 'import unittest\n' }, ['python3 -m unittest']],
      [{ 'test_root.py': 'import unittest\n', 'tests/test_lake.py': 'import unittest\n', 'test/test_boat.py': 'import unittest\n' },
        ['python3 -m unittest', 'python3 -m unittest discover -s tests', 'python3 -m unittest discover -s test']],
      [{ 'test_root.py': 'import unittest\n', 'tests/__init__.py': '', 'tests/test_lake.py': 'import unittest\n' }, ['python3 -m unittest']],
      [{ ...script('jest', { packageManager: { toString: 1 } }), 'yarn.lock': '' }, ['yarn test']],
      [{ 'tests/test_lake.py': 'import pytest\n' }, ['python3 -m pytest']],
      [{ 'pyproject.toml': '[tool.pytest.ini_options]\n' }, ['python3 -m pytest']],
      [{ 'pyproject.toml': '[project]\nname = "blue-lake"\n' }, []],
      [{ 'Cargo.toml': '[package]\n' }, ['cargo test']],
      [{ 'go.mod': 'module example.org/lake\n' }, ['go test ./...']],
      [{ Makefile: '.PHONY: test\nbuild:\n\ttrue\ntest: build\n\ttrue\n' }, ['make test']],
      [{ Makefile: 'test := no\nbuild: test.c\n\ttrue\n' }, []],
      [{ 'README.md': 'Blue Lake Supply\n' }, []],
    ]) assert.deepEqual(found(files), expected, JSON.stringify(files));
    assert.deepEqual(found({ 'test_lake.py': 'import unittest\n' }, 'win32'), ['python -m unittest']);
    assert.deepEqual(found({ 'test_lake.py': 'import unittest\n' }, 'linux'), ['python3 -m unittest']);
    const empty = project({}), full = project({ 'go.mod': 'module example.org/lake\n' });
    assert.deepEqual(findTestCommands([empty, full]).map(({ command }) => command), ['go test ./...']);
    ok('test command: found in package.json, Python, Rust, Go and Make projects without running their code, for macOS, Linux and Windows');

    for (const [command, rules] of [
      ['python3 -m unittest', ['Bash(python3 -m unittest)']],
      ['python3  -m unittest discover -s tests', ['Bash(python3 -m unittest discover -s tests)']],
      ['node --test test/', ['Bash(node --test test/)']],
      ['node test/all.js', ['Bash(node test/all.js)']],
      ['node scripts/check.js', ['Bash(node scripts/check.js)']],
      ['node test/../lib/all.js', ['Bash(node test/../lib/all.js)']],
      ['npm run test:unit', ['Bash(npm run test:unit)']],
      ['uv run python -m pytest', ['Bash(uv run python -m pytest)']],
      ['./gradlew test', ['Bash(./gradlew test)']],
      ['make test', ['Bash(make test)']],
      ['pnpm test', ['Bash(pnpm test)']],
      ['yarn test', ['Bash(yarn test)']],
    ]) assert.deepEqual(parseTestCommand(command).rules, rules, command);
    for (const command of ['', ' ', 'bash', '/bin/sh run.sh', 'env node --test', 'sudo make test', 'node', 'node -e', 'node -p --test',
      'python3', 'python3 -c', 'python3 -', 'python3 -m', 'python3.12 -c -m unittest', 'npm', 'npm run', 'npm exec', 'npx', 'npx -c',
      'npx bash', 'npm exec sh', 'uv run python', 'deno eval', 'bun repl', 'cmd.exe', 'npm test && ls', 'npm test; ls', 'npm test | cat',
      'npm test > out', 'npm test $(ls)', 'npm test `ls`', 'npm test\nls', 'node "a b"', 'npm test,Bash', 'npm test:*', 'x)', 'A=1 npm test',
      'pnpm sh', 'bun bash', 'yarn node -e', 'pnpm node -p', 'node --test -p x', 'node --test --eval=x',
      null, false, ['node --test'], '-x', 'node:', 'node --test\n', '\rnode --test', 'node --test\u2028', 'node --test\u2029']) {
      assert.throws(() => parseTestCommand(command), /^Error: --test-command was refused: [^\n]+$/, JSON.stringify(command));
    }
    ok('test command: only one plain command gets a rule, and shells, bare interpreters and shell signs are refused');

    const lake = project({ 'test/all.js': '', 'test/one.js': '', 'app.js': '' });
    assert.deepEqual(matchTests({ named: 'node test/all.js', folders: [lake] }).rules,
      ['Bash(node test/all.js)', 'Bash(node test/one.js)']);
    assert.deepEqual(matchTests({ named: 'node --test test/', folders: [lake] }).rules,
      ['Bash(node --test test/)', 'Bash(node --test test/all.js)', 'Bash(node --test test/one.js)']);
    const rulesOf = files => matchTests({ folders: [project(files)], platform: 'darwin' }).rules;
    assert.deepEqual(rulesOf({ 'go.mod': 'module example.org/lake\n', 'lake_test.go': '', 'boat/boat.go': '', 'boat/boat_test.go': '', 'vendor/x/x_test.go': '' }),
      ['Bash(go test ./...)', 'Bash(go test .)', 'Bash(go test ./boat)']);
    assert.deepEqual(rulesOf({ 'Cargo.toml': '[package]\n', 'tests/boat.rs': '', 'tests/common/mod.rs': '' }),
      ['Bash(cargo test)', 'Bash(cargo test --test boat)']);
    assert.deepEqual(rulesOf({ ...script('jest'), 'src/boat.test.js': '', 'src/boat.js': '', 'test/unit/sail.js': '', 'node_modules/x/x.test.js': '' }),
      ['Bash(npm test)', 'Bash(npm test -- src/boat.test.js)', 'Bash(npm test -- test/unit/sail.js)']);
    assert.match(matchTests({ named: 'node test/all.js', folders: [lake] }).note, /one existing test file, such as `node test\/one\.js`/);
    const make = matchTests({ named: 'make test', folders: [lake] });
    assert.doesNotMatch(make.note, /for one test file/);
    const none = matchTests({ folders: [empty] });
    assert.deepEqual(none.rules, []);
    assert.match(none.line, /^No test command is allowed for Claude: [^\n]+--test-command[^\n]+$/);
    assert.match(none.note, /cannot run its tests/);
    assert.deepEqual(matchTests({ named: 'python3 -m unittest', folders: [full] }).rules, ['Bash(python3 -m unittest)']);

    const several = matchTests({ named: ['npm test', 'npm test -- --grep lake', 'make  test', 'npm test'], folders: [lake] });
    assert.deepEqual(several.rules, ['Bash(npm test)', 'Bash(npm test -- --grep lake)', 'Bash(make test)',
      'Bash(npm test -- test/all.js)', 'Bash(npm test -- test/one.js)',
      'Bash(npm test -- --grep lake -- test/all.js)', 'Bash(npm test -- --grep lake -- test/one.js)']);
    assert.equal(several.line, 'Test command for Claude: `npm test`, `npm test -- --grep lake`, `make test`.');
    assert.ok(several.note.includes('such as `npm test -- test/all.js`, `npm test -- --grep lake -- test/all.js`.'));
    assert.match(several.note, /Only these exact lines, or the same form for another committed test file, are allowed\. Any other flag, argument or test command is refused\./);
    const both = matchTests({ named: ['node test/all.js', 'node test/one.js'], folders: [lake] });
    assert.deepEqual(both.rules, ['Bash(node test/all.js)', 'Bash(node test/one.js)']);
    assert.doesNotMatch(both.note, /such as/);
    assert.match(make.note, /Only these exact lines are allowed\./);
    assert.throws(() => chooseTests({ named: ['npm test', 'bash'], folders: [lake] }),
      /^Error: --test-command was refused: number 2: bash can run any command\. [^\n]+$/);
    ok('test command: several named commands are each allowed exactly as written, and the players are told which');

    // Named lines replace the others, so the hint must say to repeat the flag for the ones to keep.
    for (const { note } of [several, make]) assert.ok(note.endsWith('so the user can allow it with --test-command, repeating it for every line to keep.'), note);
    ok('test command: the players are told that the flag is repeated for every line to keep');

    // An npm line that already names a test file keeps its rules, but gives no odd example with a second file.
    const fileToo = matchTests({ named: ['npm test', 'npm test -- test/all.js'], folders: [lake] });
    assert.deepEqual(fileToo.rules, ['Bash(npm test)', 'Bash(npm test -- test/all.js)', 'Bash(npm test -- test/one.js)',
      'Bash(npm test -- test/all.js -- test/all.js)', 'Bash(npm test -- test/all.js -- test/one.js)']);
    assert.ok(fileToo.note.includes('such as `npm test -- test/one.js`. Run it'), fileToo.note);
    for (const command of ['npm test -- test/all.js', 'npm run test:unit -- --bail ./src/boat.test.ts', 'npm test -- --spec=test/all.js', 'npm run pytest -- tests/test_lake.py']) {
      const { note } = testRules(chooseTests({ named: command, folders: [lake] }), ['test/one.js', 'tests/test_boat.py']);
      assert.doesNotMatch(note, /such as/, command);
      assert.match(note, /Only these exact lines are allowed\./, command);
    }
    assert.match(matchTests({ named: 'npm test -- --grep test-boat', folders: [lake] }).note, /such as `npm test -- --grep test-boat -- test\/all\.js`/);
    ok('test command: an npm line that names a test file gives no example with a second one');

    // The commands share the room for file rules. Once it runs out, the note promises only some files.
    const many = Array.from({ length: 2000 }, (_, i) => `test/boat-${i}.js`);
    for (const lines of [['npm test'], ['npm test', 'npm test -- --grep lake']]) {
      const chosen = chooseTests({ named: lines, folders: [lake] });
      const cut = testRules(chosen, many);
      assert.deepEqual(cut.rules.slice(0, lines.length), lines.map(line => `Bash(${line})`));
      assert.ok(cut.rules.length > lines.length && cut.rules.length < many.length);
      assert.ok(!cut.rules.some(rule => rule.includes('--grep lake -- ')), 'the second command has no room left');
      assert.match(cut.note, /, whole or for some committed test files, such as `npm test -- test\/boat-0\.js`\. /);
      assert.match(cut.note, /Only these exact lines, or the same form for some committed test files, are allowed\./);
      assert.doesNotMatch(testRules(chosen, many.slice(0, 5)).note, /some committed test files/);
    }
    ok('test command: the players are told when only some test files have a rule');

    // A turn's own test files: the command stays the one chosen at the start, and the file rules come
    // from what Git has committed, never from the folder on disk. Paths from Git are the same on
    // macOS, Linux and Windows.
    const pond = project({ 'package.json': '{"scripts":{"test":"node --test"}}', 'test/disk.js': '' });
    for (const [platform, python] of [['darwin', 'python3'], ['linux', 'python3'], ['win32', 'python']]) {
      const chosen = chooseTests({ folders: [pond], platform });
      const entry = (file, mode = '100644 blob') => `${mode} ${'a'.repeat(40)}\t${file}\0`;
      const tree = ['package.json', 'app/test/boat.js', 'test/new.js', 'test/-e.js', 'test/two words.js', 'test/a,Bash.js', '@args/test/x.js',
        'node_modules/x/x.test.js'].map(file => entry(file)).join('') + entry('test/run.js', '100755 blob') +
        entry('test/link.js', '120000 blob') + entry('test/module.js', '160000 commit');
      assert.deepEqual(testRules(chosen, committedFiles(tree, '')).rules, ['Bash(npm test)', 'Bash(node --test)',
        ...['npm test --', 'node --test'].flatMap(command => ['test/new.js', 'test/run.js', 'app/test/boat.js'].map(file => `Bash(${command} ${file})`))], platform);
      assert.deepEqual(testRules(chosen, committedFiles(tree, 'app')).rules, ['Bash(npm test)', 'Bash(node --test)',
        'Bash(npm test -- test/boat.js)', 'Bash(node --test test/boat.js)']);
      assert.deepEqual(testRules(chosen, []).rules, ['Bash(npm test)', 'Bash(node --test)']);
      const lakeTests = chooseTests({ folders: [project({ 'test_lake.py': 'import unittest\n' })], platform });
      assert.deepEqual(testRules(lakeTests, ['test_lake.py', 'test_new.py']).rules,
        ['', ' test_lake.py', ' test_new.py'].map(file => `Bash(${python} -m unittest${file})`));
    }
    const named = (command, paths) => testRules(chooseTests({ named: command, folders: [pond] }), paths).rules;
    assert.deepEqual(named('node test/all.js', ['test/all.js', 'test/new.js']), ['Bash(node test/all.js)', 'Bash(node test/new.js)']);
    assert.deepEqual(named('node --test test/', ['test/new.js']), ['Bash(node --test test/)', 'Bash(node --test test/new.js)']);
    assert.deepEqual(named('/opt/node/bin/node --test test/', ['test/new.js']),
      ['Bash(/opt/node/bin/node --test test/)', 'Bash(/opt/node/bin/node --test test/new.js)']);
    assert.deepEqual(named('go test ./...', ['boat/boat_test.go']), ['Bash(go test ./...)', 'Bash(go test ./boat)']);
    assert.deepEqual(named('cargo test', ['tests/boat.rs', 'tests/common/mod.rs']), ['Bash(cargo test)', 'Bash(cargo test --test boat)']);
    assert.deepEqual(named('make test', ['test/new.js']), ['Bash(make test)']);
    ok('test command: file rules come from committed paths, without links, odd names or another command, for macOS, Linux and Windows');

    // Only possible test files are kept, and only so many, before any folder list is built.
    const treeOf = files => files.map(file => `100644 blob ${'a'.repeat(40)}\t${file}\0`).join('');
    const possible = ['Spec/a.js', 'lib/boat.test.js', 'lib/boat_test.go', 'test_lake.py', 'tests/boat.rs'];
    assert.deepEqual(committedFiles(treeOf(['lib/boat.js', 'latest/boat.js', 'node_modules/x/test/a.js', ...possible]), ''), possible);
    assert.equal(committedFiles(treeOf(Array.from({ length: 20_001 }, (_, i) => `test/${i}.js`)), '').length, 20_000);
    // Excluded folders do not use up the limit. A script inside one still finds its neighbours.
    const built = Array.from({ length: 20_000 }, (_, i) => `build/test/${i}.js`);
    assert.ok(committedFiles(treeOf([...built, 'test/real.js']), '').includes('test/real.js'), 'the real test is kept');
    assert.ok(committedFiles(treeOf(['build/tests/run.js']), '').includes('build/tests/run.js'));
    for (const [command, needed] of [['make test', false], ['node scripts/check.js', false], ['go vet', false], ['npm test', true],
      ['node test/all.js', true], ['go test ./...', true], ['cargo test', true]]) {
      assert.equal(chooseTests({ named: command, folders: [pond] }).needsFiles, needed, command);
    }
    assert.equal(chooseTests({ folders: [empty] }).needsFiles, false);
    ok('test command: the list of committed files is bounded, and skipped for commands without file rules');

    const longest = 'node ' + 'a'.repeat(195);
    assert.deepEqual(parseTestCommand(longest).rules, [`Bash(${longest})`]);
    assert.throws(() => parseTestCommand(longest + 'a'), /^Error: --test-command was refused: it is longer than 200 characters\. [^\n]+$/);
    assert.throws(() => parseTestCommand(' ' + longest), /longer than 200 characters/);
    ok('test command: a command over 200 characters is refused');

    // The flag is read before the platform check, so these refusals are the same everywhere.
    let r = run(['--test-command', 'npm test', 'Count to three']);
    assert.equal(r.status, 2, r.stderr);
    assert.match(r.stderr, /--test-command requires --code\./);
    r = run(['--code', '--test-command', 'bash', 'Fix the lake']);
    assert.equal(r.status, 2, r.stderr);
    assert.match(r.stderr, /--test-command was refused: bash can run any command/);
    assert.equal(r.log, '');
    for (const [flags, number] of [[['npm test', 'bash'], 2], [['bash', 'npm test'], 1]]) {
      r = run(['--code', ...flags.flatMap(command => ['--test-command', command]), 'Fix the lake']);
      assert.equal(r.status, 2, r.stderr);
      assert.ok(r.stderr.includes(`--test-command was refused: number ${number}: bash can run any command`), r.stderr);
      assert.equal(r.log, '');
    }
    ok('test command: the terminal flag needs --code and refuses a shell before any player starts');

    if (!CODE_OK) return;
    const repo = files => {
      const dir = project(files);
      for (const args of [['init', '-q'], ['add', '-A'], ['-c', 'user.name=t', '-c', 'user.email=t@example.org', 'commit', '-qm', 'start']]) {
        assert.equal(spawnSync('git', args, { cwd: dir }).status, 0);
      }
      return dir;
    };
    const match = (files, ...flags) => {
      const result = run(['--code', '--auto', '--turns', '3', ...flags, 'Fix the lake'], { cwd: repo(files) });
      assert.equal(result.status, 0, result.stderr);
      const calls = result.log.trim().split('\n').map(parseCall).filter(call => call[0] === 'claude');
      assert.equal(calls.length, 2, 'one fresh and one resumed Claude turn');
      const value = (call, flag) => call[call.indexOf(flag) + 1];
      const [fresh, resumed] = calls.map(call => value(call, '--allowedTools').split(','));
      assert.deepEqual(resumed, fresh);
      for (const call of calls) {
        const { sandbox } = JSON.parse(value(call, '--settings'));
        assert.equal(sandbox.enabled, true);
        assert.equal(sandbox.allowUnsandboxedCommands, false);
        assert.deepEqual(sandbox.excludedCommands, []);
        assert.deepEqual(sandbox.network, { allowedDomains: [] });
      }
      return { ...result, allowed: fresh };
    };
    const python = { 'app.py': '', 'test_lake.py': 'import unittest\n' };
    r = match(python);
    assert.ok(r.allowed.includes('Bash(python3 -m unittest)'), r.allowed.join(' '));
    assert.match(r.stderr, /Test command for Claude: `python3 -m unittest`\./);
    for (const turn of [1, 2, 3]) assert.match(r.prompt(turn), /Claude may run `python3 -m unittest`/);

    r = match({ ...python, 'test/one.js': '' }, '--test-command', 'node test/all.js');
    assert.ok(r.allowed.includes('Bash(node test/one.js)') && r.allowed.includes('Bash(node test/all.js)') && !r.allowed.some(rule => rule.includes('unittest')), r.allowed.join(' '));

    r = match({ ...python, 'test/one.js': '' }, '--test-command', 'node test/one.js --grep lake', '--test-command', 'make test');
    assert.deepEqual(r.allowed.filter(rule => rule.startsWith('Bash(')), ['Bash(git status:*)', 'Bash(git diff:*)', 'Bash(git log:*)',
      'Bash(node test/one.js --grep lake)', 'Bash(make test)']);
    assert.match(r.stderr, /Test command for Claude: `node test\/one\.js --grep lake`, `make test`\./);
    for (const turn of [1, 2, 3]) assert.match(r.prompt(turn), /Claude may run `node test\/one\.js --grep lake`, `make test` in this match/);

    r = match({ 'app.js': '1\n' });
    assert.deepEqual(r.allowed.filter(rule => rule.startsWith('Bash(')), ['Bash(git status:*)', 'Bash(git diff:*)', 'Bash(git log:*)']);
    assert.equal(r.stderr.match(/No test command is allowed for Claude/g).length, 1);
    for (const turn of [1, 2, 3]) assert.match(r.prompt(turn), /spar found no test command in this project/);
    ok('test command: code matches allow it in the same offline sandbox on fresh and resumed turns, and both players are told');

    // Started in src/, with the command at the top: "app.js" in the task means src/app.js.
    const top = repo({ ...script('node --test'), 'app.js': '1\n', 'src/app.js': '2\n' });
    r = run(['--code', '--auto', '--turns', '3', 'Fix app.js'], { cwd: path.join(top, 'src') });
    assert.equal(r.status, 0, r.stderr);
    for (const turn of [1, 2, 3]) assert.match(r.prompt(turn), /Paths in the task are relative to `src\/`, the folder where the match was started/);
    assert.match(r.prompt(1), /Task \(paths in it are relative to `src\/`/);
    assert.doesNotMatch(r.prompt(1), /in the current folder/);
    ok('test command: Claude at the top is told that task paths start in the folder where the match was started');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
};
