'use strict';
// Windows launches: npm .cmd shims are read and started as node + script or directly as a package
// .exe, never through cmd.exe. These checks run on every platform. The last one is a real match
// through the fake CLIs, which on Windows CI goes through the .cmd shims in test/fakes/bin.
const assert = require('assert/strict');
const fs = require('fs'), os = require('os'), path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const SHIMS = path.join(__dirname, 'fixtures', 'cmd-shims');
const TASK = 'Fix 100% of %PATH% & "quoted" | piped ^ caret  two  spaces, %USERNAME%!';

module.exports = function windowsLaunchTests({ ok, run }) {
  const { parseCmdShim, windowsLaunch, spawnPlan, agentEnv, stripLoaders } = require('../lib/run');
  // Git may check fixtures out with Windows line endings; tests add \r\n themselves where it matters.
  const shim = name => fs.readFileSync(path.join(SHIMS, name), 'utf8').replace(/\r\n/g, '\n');

  // The parser on its own: classic, intermediate and current npm layouts, package .exe shims,
  // Windows line endings, and every shape it must refuse.
  assert.deepEqual(parseCmdShim(shim('classic.cmd')), { kind: 'node', target: 'node_modules\\@openai\\codex\\bin\\codex.js' });
  assert.deepEqual(parseCmdShim(shim('current.cmd')), { kind: 'node', target: 'node_modules\\@anthropic-ai\\claude-code\\cli.js' });
  assert.deepEqual(parseCmdShim(shim('current.cmd').replace(/\n/g, '\r\n')), { kind: 'node', target: 'node_modules\\@anthropic-ai\\claude-code\\cli.js' });
  assert.deepEqual(parseCmdShim(shim('classic.cmd').replace(/\n/g, '\r\n')), { kind: 'node', target: 'node_modules\\@openai\\codex\\bin\\codex.js' });
  assert.deepEqual(parseCmdShim(shim('spaces.cmd')), { kind: 'node', target: 'node_modules\\my tool\\bin\\my cli.js' });
  assert.equal(parseCmdShim(shim('hand-written.cmd')), null, 'a hand-written launcher with its own arguments');
  assert.equal(parseCmdShim(shim('sh-program.cmd')), null, 'a shim that runs sh, not node');
  assert.equal(parseCmdShim(shim('extra-flags.cmd')), null, 'node flags before the script');
  assert.equal(parseCmdShim(''), null);
  assert.equal(parseCmdShim('@echo off\r\necho hello\r\n'), null);
  assert.equal(parseCmdShim(shim('classic.cmd').replace('codex\\bin\\codex.js" %*\n)', 'other\\cli.js" %*\n)')), null, 'two different scripts');
  assert.equal(parseCmdShim(shim('current.cmd').replace(/^.*SET "_prog=.*$/gm, '')), null, '%_prog% never set');
  assert.equal(parseCmdShim(shim('current.cmd').replace('endLocal & goto', 'evil.exe & endLocal & goto')), null, 'another command on the launch line');
  assert.equal(parseCmdShim(shim('current.cmd').replace('cli.js" %*', 'cli.js" %* & calc')), null, 'a command after the launch');
  // The intermediate npm layout: "%_prog%" without the endLocal & goto prefix, ENDLOCAL after it.
  assert.deepEqual(parseCmdShim(shim('intermediate.cmd')), { kind: 'node', target: 'node_modules\\@openai\\codex\\bin\\codex.js' });
  assert.deepEqual(parseCmdShim(shim('intermediate.cmd').replace(/\n/g, '\r\n')), { kind: 'node', target: 'node_modules\\@openai\\codex\\bin\\codex.js' });
  // Refused on purpose: Node options copied from a shebang.
  assert.equal(parseCmdShim(shim('shebang-flags.cmd')), null, 'Node options from a shebang');
  // Native .exe-target npm shims (such as Claude Code 2.1.300): accepted when inside a package folder.
  assert.deepEqual(parseCmdShim(shim('claude-exe.cmd')), { kind: 'exe', target: 'node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe' });
  assert.deepEqual(parseCmdShim(shim('claude-exe.cmd').replace(/\n/g, '\r\n')), { kind: 'exe', target: 'node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe' });
  assert.deepEqual(parseCmdShim(shim('exe-target.cmd')), { kind: 'exe', target: 'node_modules\\tool\\bin\\tool.exe' });
  assert.equal(parseCmdShim(shim('exe-target.cmd').replace('tool.exe"   %*', 'tool.exe" --flag %*')), null, 'extra flags on a .exe shim');
  assert.equal(parseCmdShim(shim('exe-target.cmd').replace('%*', '%* & calc')), null, 'trailing command on a .exe shim');
  const withExePath = p => shim('exe-target.cmd').replace('node_modules\\tool\\bin\\tool.exe', p);
  assert.equal(parseCmdShim(withExePath('tool.exe')), null, 'a .exe directly beside the shim');
  assert.equal(parseCmdShim(withExePath('node_modules\\tool.exe')), null, 'a .exe directly in node_modules');
  assert.equal(parseCmdShim(withExePath('node_modules\\@scope\\tool.exe')), null, 'a .exe directly in a scope folder');
  assert.equal(parseCmdShim(withExePath('node_modules\\.bin\\tool.exe')), null, 'a .exe in node_modules\\.bin');
  assert.equal(parseCmdShim(withExePath('node_modules\\tool\\bin\\tool.cmd')), null, 'a non-.exe target without node');
  // The ".." rule: allowed once, as the first part only (a node_modules\.bin shim), never deeper.
  assert.deepEqual(parseCmdShim(shim('dot-bin.cmd')), { kind: 'node', target: '..\\@scope\\tool\\cli.js' });
  const withPath = p => shim('current.cmd').replace('node_modules\\@anthropic-ai\\claude-code\\cli.js', p);
  assert.equal(parseCmdShim(withPath('..\\..\\anything.js')), null, '".." twice');
  assert.equal(parseCmdShim(withPath('node_modules\\..\\..\\x.js')), null, '".." after the first part');
  assert.equal(parseCmdShim(withPath('a\\..\\x.js')), null, '".." in the middle');
  assert.equal(parseCmdShim(withPath('.\\x.js')), null, 'a "." part');
  assert.equal(parseCmdShim(withPath('...\\x.js')), null, 'a "..." part');
  assert.equal(parseCmdShim(withPath('node_modules\\tool \\cli.js')), null, 'part ending in a space');
  assert.equal(parseCmdShim(withPath('node_modules\\tool.\\cli.js')), null, 'part ending in a dot');
  assert.equal(parseCmdShim(withPath('node_modules\\tool\\cli.js.')), null, 'file name ending in a dot');
  // ":" (a drive-relative jump or an alternate data stream) and "/" are refused anywhere in the path.
  assert.equal(parseCmdShim(withPath('C:\\x.js')), null, 'a drive');
  assert.equal(parseCmdShim(withPath('node_modules\\tool\\cli.js:stream')), null, 'an alternate data stream');
  assert.equal(parseCmdShim(withPath('node_modules/tool/cli.js')), null, 'forward slashes');
  assert.equal(parseCmdShim(withPath('..\\tool/..\\..\\x.js')), null, 'a "/" hiding a ".."');
  ok('npm .cmd shim parser reads classic, intermediate, current and package .exe shims and refuses anything else');

  // Resolving real files: a folder with spaces, .exe started directly, refusal with a clear message.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spar shim test '));
  try {
    const copy = (name, as = name) => { const f = path.join(dir, as); fs.writeFileSync(f, shim(name).replace(/\n/g, '\r\n')); return f; };
    const target = (...parts) => { const f = path.join(dir, ...parts); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, '// cli\n'); return f; };
    const node = path.join(dir, 'pinned node.exe');
    const codexJs = target('node_modules', '@openai', 'codex', 'bin', 'codex.js');
    const claudeJs = target('node_modules', '@anthropic-ai', 'claude-code', 'cli.js');
    const spacedJs = target('node_modules', 'my tool', 'bin', 'my cli.js');
    assert.deepEqual(windowsLaunch(copy('classic.cmd', 'codex.cmd'), node), { command: node, prefix: [codexJs] });
    assert.deepEqual(windowsLaunch(copy('current.cmd', 'claude.CMD'), node), { command: node, prefix: [claudeJs] });
    assert.deepEqual(windowsLaunch(copy('spaces.cmd', 'my cli.cmd')), { command: process.execPath, prefix: [spacedJs] });
    assert.deepEqual(windowsLaunch(path.join(dir, 'codex.exe')), { command: path.join(dir, 'codex.exe'), prefix: [] });
    const refused = /won't run it\..*never goes through cmd\.exe/;
    assert.throws(() => windowsLaunch(copy('hand-written.cmd', 'hand.cmd')), refused);
    assert.throws(() => windowsLaunch(copy('sh-program.cmd', 'sh.bat')), refused);
    assert.throws(() => windowsLaunch(copy('extra-flags.cmd', 'flags.cmd')), refused);
    assert.throws(() => windowsLaunch(copy('shebang-flags.cmd', 'shebang.cmd')), refused);
    const toolExe = target('node_modules', 'tool', 'bin', 'tool.exe');
    const claudeExe = target('node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe');
    assert.deepEqual(windowsLaunch(copy('exe-target.cmd', 'tool.cmd'), node), { command: toolExe, prefix: [] });
    assert.deepEqual(windowsLaunch(copy('claude-exe.cmd', 'claude-native.cmd'), node), { command: claudeExe, prefix: [] });
    assert.deepEqual(windowsLaunch(copy('intermediate.cmd', 'codex2.cmd'), node), { command: node, prefix: [codexJs] });
    // A node_modules\.bin shim: one leading ".." resolves to the folder above the shim's own.
    const binDir = path.join(dir, 'node_modules', '.bin'); fs.mkdirSync(binDir, { recursive: true });
    const scoped = target('node_modules', '@scope', 'tool', 'cli.js');
    fs.writeFileSync(path.join(binDir, 'tool.cmd'), shim('dot-bin.cmd'));
    assert.deepEqual(windowsLaunch(path.join(binDir, 'tool.cmd'), node), { command: node, prefix: [scoped] });
    const dotBinExe = shim('claude-exe.cmd').replace('node_modules\\', '..\\');
    fs.writeFileSync(path.join(binDir, 'claude-bin.cmd'), dotBinExe);
    assert.deepEqual(windowsLaunch(path.join(binDir, 'claude-bin.cmd'), node), { command: claudeExe, prefix: [] });
    // A ".." .exe shim outside node_modules\.bin is refused.
    const subDir = path.join(dir, 'other'); fs.mkdirSync(subDir, { recursive: true });
    target('sibling', 'bin', 'sibling.exe');
    fs.writeFileSync(path.join(subDir, 'escape.cmd'), shim('exe-target.cmd').replace('node_modules\\tool\\bin\\tool.exe', '..\\sibling\\bin\\sibling.exe'));
    assert.throws(() => windowsLaunch(path.join(subDir, 'escape.cmd')), refused, '.. .exe outside node_modules\\.bin');
    if (process.platform !== 'win32') {
      const outsideExe = target('outside.exe');
      const symBin = path.join(dir, 'node_modules', 'sym', 'bin'); fs.mkdirSync(symBin, { recursive: true });
      fs.symlinkSync(outsideExe, path.join(symBin, 'sym.exe'));
      fs.writeFileSync(path.join(dir, 'sym.cmd'), shim('exe-target.cmd').replace('node_modules\\tool\\bin\\tool.exe', 'node_modules\\sym\\bin\\sym.exe'));
      assert.throws(() => windowsLaunch(path.join(dir, 'sym.cmd')), refused, 'a symlink escaping the package folder');
    }
    fs.rmSync(claudeExe);
    assert.throws(() => windowsLaunch(path.join(dir, 'claude-native.cmd')), refused, 'the .exe the shim names is missing');
    fs.rmSync(claudeJs);
    assert.throws(() => windowsLaunch(path.join(dir, 'claude.CMD')), refused, 'the script the shim names is missing');
    assert.throws(() => windowsLaunch(path.join(dir, 'missing.cmd')), refused);
    assert.throws(() => windowsLaunch(path.join(dir, 'tool.ps1')), /only starts a \.exe, or an npm \.cmd shim/);
    ok('Windows CLI resolution: .exe directly, npm shims as node + script or package .exe (spaces kept), anything uncertain refused');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }

  // The spawn spar builds never uses a shell, and the arguments are exactly the array it was given.
  const launches = [{ command: 'C:\\Program Files\\nodejs\\node.exe', prefix: ['C:\\Users\\A B\\cli.js'] }, { command: 'C:\\tools\\codex.exe', prefix: [] }];
  for (const launch of launches) {
    for (const win of [true, false]) {
      for (const guarded of [true, false]) {
        const plan = spawnPlan(launch, ['--system-prompt', TASK, '--model', 'x'], { cwd: 'c', env: {}, win, guarded });
        assert.equal(plan.options.shell, false);
        assert.ok(!('windowsVerbatimArguments' in plan.options));
        assert.deepEqual(plan.args.slice(-4), ['--system-prompt', TASK, '--model', 'x']);
        if (win) assert.deepEqual(plan, { command: launch.command, args: [...launch.prefix, '--system-prompt', TASK, '--model', 'x'], options: { cwd: 'c', env: { GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'credential.helper', GIT_CONFIG_VALUE_0: '' }, shell: false, windowsHide: true } });
      }
    }
  }
  // Exercise runCli and cliVersion as if on Windows, with spies in place of child process launches.
  const probe = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-winrun-'));
  try {
    fs.writeFileSync(path.join(probe, 'claude.cmd'), shim('current.cmd'));
    fs.mkdirSync(path.join(probe, 'node_modules', '@anthropic-ai', 'claude-code', 'bin'), { recursive: true });
    fs.writeFileSync(path.join(probe, 'node_modules', '@anthropic-ai', 'claude-code', 'cli.js'), '');
    fs.writeFileSync(path.join(probe, 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe'), '');
    fs.writeFileSync(path.join(probe, 'claude-exe.cmd'), shim('claude-exe.cmd'));
    fs.writeFileSync(path.join(probe, 'direct.exe'), '');
    fs.writeFileSync(path.join(probe, 'odd.cmd'), shim('hand-written.cmd'));
    const r = spawnSync(process.execPath, ['-e', `
      Object.defineProperty(process, 'platform', { value: 'win32' });
      process.env.PATH = process.argv[1]; process.env.PATHEXT = '.EXE;.CMD';
      const assert = require('assert/strict');
      const cp = require('child_process'), { EventEmitter } = require('events'), { PassThrough } = require('stream');
      const calls = [];
      const versionCalls = [];
      cp.spawnSync = (command, args, options) => {
        versionCalls.push({ command, args, shell: options.shell });
        return { status: 0, stdout: '1.2.3\\n' };
      };
      cp.spawn = (command, args, options) => {
        calls.push({ command, args, options });
        const child = new EventEmitter();
        Object.assign(child, { pid: 1, exitCode: 0, stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough() });
        let input = ''; child.stdin.on('data', d => { input += d; });
        child.stdin.on('finish', () => { calls.at(-1).input = input; setImmediate(() => { child.stdout.end(); child.stderr.end(); child.emit('close', 0); }); });
        return child;
      };
      const run = require('./lib/run');
      (async () => {
        const task = process.argv[2];
        const pinnedPath = run.pinCli('claude');
        await run.runCli('claude', ['-p', '--system-prompt', task], { input: task, env: {} });
        assert.equal(calls.length, 1);
        const [call] = calls;
        assert.equal(call.options.shell, false);
        assert.equal(call.command, process.execPath);
        assert.equal(call.args[0], process.argv[3]);
        assert.deepEqual(call.args.slice(1), ['-p', '--system-prompt', task]);
        assert.equal(call.input, task);
        assert.ok(run.pinnedFiles('claude').includes(call.args[0]));
        assert.equal(pinnedPath, process.argv[4]);
        // A .exe-target npm shim (Claude Code 2.1.300) pins and starts the .exe directly.
        const pinnedExeShim = run.pinCli('claude-exe');
        await run.runCli('claude-exe', ['-p', '--system-prompt', task], { input: task, env: {} });
        assert.equal(calls.length, 2);
        const exeCall = calls[1];
        assert.equal(exeCall.options.shell, false);
        assert.equal(exeCall.command, process.argv[5]);
        assert.deepEqual(exeCall.args, ['-p', '--system-prompt', task]);
        assert.equal(exeCall.input, task);
        assert.equal(pinnedExeShim, process.argv[6]);
        assert.ok(run.pinnedFiles('claude-exe').includes(process.argv[5]));
        assert.ok(run.pinnedFiles('claude-exe').includes(process.argv[6]));
        assert.throws(() => run.pinCli('odd'), /won't run it/);
        await assert.rejects(run.runCli('odd', ['x']), /won't run it/);
        assert.equal(calls.length, 2, 'nothing started for a refused shim');

        for (const [bin, command] of [['direct', process.argv[7]], ['claude-exe', process.argv[5]]]) {
          const before = calls.length;
          await run.runCli(bin, ['x'], { nativeWindows: true, env: {} });
          assert.equal(calls.length, before + 1);
          const nativeCall = calls.at(-1);
          assert.equal(nativeCall.options.shell, false);
          assert.equal(nativeCall.command, command);
          assert.deepEqual(nativeCall.args, ['x']);
        }
        await assert.rejects(run.runCli('claude', ['x'], { nativeWindows: true }), /requires a native executable/);
        assert.equal(calls.length, 4, 'nothing started for a Node shim in native mode');

        assert.equal(run.cliVersion('claude'), '1.2.3');
        assert.equal(run.cliVersion('claude-exe'), '1.2.3');
        assert.equal(run.cliVersion('odd'), null);
        assert.deepEqual(versionCalls, [
          { command: process.execPath, args: [process.argv[3], '--version'], shell: false },
          { command: process.argv[5], args: ['--version'], shell: false }
        ]);
      })().catch(e => { console.error(e); process.exitCode = 1; });
    `, probe, TASK,
      path.join(probe, 'node_modules', '@anthropic-ai', 'claude-code', 'cli.js'),
      path.join(probe, 'claude.cmd'),
      path.join(probe, 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe'),
      path.join(probe, 'claude-exe.cmd'),
      path.join(probe, 'direct.exe')], { cwd: ROOT, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    const siblingNode = path.join(probe, 'node.exe');
    fs.writeFileSync(siblingNode, '');
    fs.copyFileSync(path.join(probe, 'claude-exe.cmd'), path.join(probe, 'codex.cmd'));
    const doctor = (platform, execPath, acl = '') => {
      return spawnSync(process.execPath, ['-e', `
        Object.defineProperty(process, 'platform', { value: process.argv[2] });
        Object.defineProperty(process, 'execPath', { value: process.argv[3] });
        process.env.PATH = process.argv[1]; process.env.PATHEXT = '.EXE;.CMD';
        const path = require('path');
        if (process.argv[4]) {
          const root = path.join(process.env.HOME, '.spar');
          const fixture = require('./test/fakes/profile-connector')();
          if (process.argv[4] === 'extra') fixture.setAcl(root, ' Everyone:(RX)');
        }
        const { AGENTS } = require('./lib/agents');
        for (const agent of Object.values(AGENTS)) agent.signedIn = async () => true;
        const run = require('./lib/run');
        if (process.platform !== 'win32') run.pinCli = bin => path.join(process.env.PATH, bin + '.cmd');
        run.runCli = async () => ({ code: 0, stdout: '1.2.3', stderr: '' });
        require('./lib/hub/autocapture').autocapture = () => ({ missing_paths: [] });
        process.argv = [process.execPath, path.resolve('bin/spar.js'), 'doctor'];
        require('./bin/spar.js');
      `, probe, platform, execPath, acl], { cwd: ROOT, encoding: 'utf8', env: {
        ...process.env, NO_COLOR: '1', ...(acl && { HOME: probe, USERPROFILE: 'C:/fixture', SystemRoot: 'C:/Windows' }),
      } });
    };
    const doctorLines = (platform, execPath = process.execPath) => {
      const doc = doctor(platform, execPath);
      assert.equal(doc.status, 0, doc.stderr);
      return doc.stderr.split(/\r?\n/).filter(line => /Node for npm shims|npm shim would use/.test(line));
    };
    const profiles = path.join(probe, '.spar', 'profiles');
    fs.mkdirSync(path.dirname(profiles));
    for (const state of ['absent', 'empty', 'named']) {
      if (state === 'empty') fs.mkdirSync(profiles);
      if (state === 'named') fs.mkdirSync(path.join(profiles, 'codex-work'));
      for (const acl of ['unreadable', 'extra']) {
        const doc = doctor('win32', process.execPath, acl);
        const blocked = state === 'named';
        assert.equal(doc.status, blocked ? 1 : 0, doc.stderr);
        const line = doc.stderr.split(/\r?\n/).find(text => text.includes('%USERPROFILE%\\.spar'));
        if (state === 'absent') {
          assert.equal(line, undefined, doc.stderr);
          continue;
        }
        assert.ok(line?.startsWith(blocked ? '  ✗ ' : '  ! '), doc.stderr);
        assert.match(line, acl === 'extra' ? /Everyone has read and execute.*icacls.*remove:g/
          : /access list.*Security.*SYSTEM.*Administrators/i);
      }
    }
    ok('Windows doctor ignores absent profiles, warns for an empty registry and fails for blocked accounts');
    const nodeLine = execPath => `  Node for npm shims: ${process.version} (${execPath})`;
    assert.deepEqual(doctorLines('win32'), [
      nodeLine(process.execPath),
      `  ! Claude: npm shim would use ${siblingNode}. spar uses ${process.execPath} instead.`
    ]);
    assert.deepEqual(doctorLines('win32', siblingNode), [nodeLine(siblingNode)], 'same Node');
    assert.deepEqual(doctorLines('linux'), [], 'non-Windows');
    fs.unlinkSync(siblingNode);
    assert.deepEqual(doctorLines('win32'), [nodeLine(process.execPath)], 'no sibling Node');
  } finally { fs.rmSync(probe, { recursive: true, force: true }); }
  ok('Windows launches never set shell: true; argv and stdin reach the spawn exactly as built');
  ok('Windows doctor reports its Node and warns only for the Node-script shim');

  // The native installers put claude.exe in the profile's .local\bin, which a host app's PATH can lack.
  {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-profile-'));
    try {
      const exe = path.join(home, '.local', 'bin', 'claude.exe');
      fs.mkdirSync(path.dirname(exe), { recursive: true });
      fs.writeFileSync(exe, '');
      const r = spawnSync(process.execPath, ['-e', `
        Object.defineProperty(process, 'platform', { value: 'win32' });
        process.env.PATH = ''; process.env.PATHEXT = '.EXE;.CMD';
        process.stdout.write(require(process.argv[1]).which('claude') || 'none');
      `, path.join(ROOT, 'lib', 'run.js')], { encoding: 'utf8', env: { ...process.env, HOME: home, USERPROFILE: home } });
      assert.equal(r.status, 0, r.stderr);
      assert.equal(r.stdout, exe);
      ok('Windows finds a player CLI in the profile .local folder when PATH lacks it');
      // An empty or relative profile folder would be read inside the current folder.
      for (const unsafe of ['', 'rel']) {
        const planted = path.join(home, unsafe, '.local', 'bin', 'claude.exe');
        fs.mkdirSync(path.dirname(planted), { recursive: true });
        fs.writeFileSync(planted, '');
        const out = spawnSync(process.execPath, ['-e', `
          Object.defineProperty(process, 'platform', { value: 'win32' });
          process.env.PATH = ''; process.env.PATHEXT = '.EXE;.CMD';
          process.stdout.write(require(process.argv[1]).which('claude') || 'none');
        `, path.join(ROOT, 'lib', 'run.js')], { encoding: 'utf8', cwd: home, env: { ...process.env, HOME: unsafe, USERPROFILE: unsafe } });
        assert.equal(out.status, 0, out.stderr);
        assert.equal(out.stdout, 'none', `profile ${JSON.stringify(unsafe)}`);
      }
      ok('Windows looks in no .local folder without an absolute profile path');
    } finally { fs.rmSync(home, { recursive: true, force: true }); }
  }

  // The same rule for a code match as elsewhere: nothing from a folder the players can write to.
  {
    const home = fs.mkdtempSync(path.join(ROOT, 'test', '.home-win-code-'));
    try {
      const claude = path.join(fs.realpathSync(home), '.local', 'bin', 'claude.exe');
      const winget = path.join(fs.realpathSync(home), 'Microsoft', 'WinGet', 'Packages', 'Google.AntigravityCLI_x', 'agy.exe');
      for (const file of [claude, winget]) {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, '');
      }
      const r = spawnSync(process.execPath, ['-e', `
        Object.defineProperty(process, 'platform', { value: 'win32' });
        process.env.PATH = ''; process.env.PATHEXT = '.EXE;.CMD';
        const { which } = require(process.argv[1]);
        process.stdout.write(JSON.stringify([process.argv[2], process.argv[3]].map(top => [which('claude', top), which('agy', top)])));
      `, path.join(ROOT, 'lib', 'run.js'), home, path.join(home, 'elsewhere')],
      { encoding: 'utf8', env: { ...process.env, HOME: home, USERPROFILE: home, LOCALAPPDATA: home } });
      assert.equal(r.status, 0, r.stderr);
      assert.deepEqual(JSON.parse(r.stdout), [[null, null], [claude, winget]]);
      ok('Windows code matches take no CLI from a .local or WinGet folder inside the project');
    } finally { fs.rmSync(home, { recursive: true, force: true }); }
  }

  // which() never searches the current folder on its own: not first (as cmd.exe does), and not for an
  // empty PATH entry (as a POSIX shell does). Checked as if on Windows, with a claude.exe and a
  // claude.cmd in the current folder and the only other PATH folder empty.
  {
    const here = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-cwd-'));
    const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-path-'));
    const quotedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-quoted-'));
    try {
      const packages = path.join(here, 'Microsoft', 'WinGet', 'Packages');
      for (const [name, time] of [['Google.AntigravityCLI_old', 100], ['Google.AntigravityCLI_new', 200],
        ['Google.AntigravityCLI_empty', 300], ['Other', 400]]) {
        const dir = path.join(packages, name);
        fs.mkdirSync(dir, { recursive: true });
        if (!name.endsWith('_empty')) fs.writeFileSync(path.join(dir, 'agy.exe'), '');
        fs.utimesSync(dir, time, time);
      }
      fs.writeFileSync(path.join(quotedDir, 'agy.exe'), '');
      fs.writeFileSync(path.join(here, 'claude.exe'), '');
      fs.writeFileSync(path.join(here, 'claude.cmd'), shim('current.cmd'));
      fs.writeFileSync(path.join(quotedDir, 'claude.exe'), '');
      // A copy in ~/.local/bin comes after the newest WinGet one.
      fs.mkdirSync(path.join(here, '.local', 'bin'), { recursive: true });
      fs.writeFileSync(path.join(here, '.local', 'bin', 'agy.exe'), '');
      const r = spawnSync(process.execPath, ['-e', `
        Object.defineProperty(process, 'platform', { value: 'win32' });
        const { which } = require(process.argv[1]);
        const out = {};
        for (const [name, PATH] of Object.entries({ empty: '', blank: ';' + process.argv[2] + ';', quoted: '"";' + process.argv[2], quotedFound: '"' + process.argv[3] + '"' })) {
          process.env.PATH = PATH; process.env.PATHEXT = '.EXE;.CMD';
          out[name] = which('claude');
        }
        process.env.LOCALAPPDATA = process.argv[4];
        out.pathAgy = which('agy');
        process.env.PATH = '';
        out.winget = which('agy');
        process.stdout.write(JSON.stringify(out));
      `, path.join(ROOT, 'lib', 'run.js'), elsewhere, quotedDir, here], { cwd: here, encoding: 'utf8', env: { ...process.env, HOME: here, USERPROFILE: here } });
      assert.equal(r.status, 0, r.stderr);
      assert.deepEqual(JSON.parse(r.stdout), { empty: null, blank: null, quoted: null, quotedFound: path.join(quotedDir, 'claude.exe'),
        pathAgy: path.join(quotedDir, 'agy.exe'), winget: path.join(packages, 'Google.AntigravityCLI_new', 'agy.exe') });

      const list = spawnSync(process.execPath, ['-e', `
        Object.defineProperty(process, 'platform', { value: 'win32' });
        process.env.PATH = '';
        require('./lib/agents').AGENTS.gemini.signedIn = async () => false;
        require('./lib/players').runPlayers(['list'], console.log);
      `], { cwd: ROOT, encoding: 'utf8', env: { ...process.env, HOME: here, USERPROFILE: process.platform === 'win32' ? here : 'C:/fixture', LOCALAPPDATA: here } });
      assert.equal(list.status, 0, list.stderr);
      assert.match(list.stdout, /^gemini [|] gemini [|] subscription sign-in [|] installed [|]/m);
    } finally {
      fs.rmSync(here, { recursive: true, force: true });
      fs.rmSync(elsewhere, { recursive: true, force: true });
      fs.rmSync(quotedDir, { recursive: true, force: true });
    }
    ok('which() never searches the current folder and strips quotes from PATH entries');
  }

  // A real child on this platform: % & | ^ " and spaces arrive unchanged in argv.
  {
    const echo = path.join(os.tmpdir(), `spar-argv-${process.pid}.js`);
    fs.writeFileSync(echo, 'process.stdout.write(JSON.stringify(process.argv.slice(2)))');
    try {
      const args = ['--system-prompt', TASK, '', 'a"b', 'trailing\\', '\\"', '%%', '^&|<>()'];
      const plan = spawnPlan({ command: process.execPath, prefix: [echo] }, args, {});
      const r = spawnSync(plan.command, plan.args, { ...plan.options, detached: false, encoding: 'utf8' });
      assert.equal(r.status, 0, r.stderr);
      assert.deepEqual(JSON.parse(r.stdout), args);
    } finally { fs.rmSync(echo, { force: true }); }
    ok('task text with % & | ^ quotes and spaces reaches a direct child unchanged');
  }

  // Credentials go whatever their case on Windows: Anthropic_Api_Key is ANTHROPIC_API_KEY there.
  {
    const source = { Anthropic_Api_Key: 'k1', anthropic_auth_token: 'k2', OpenAI_Api_Key: 'k3', Codex_Api_Key: 'k4', Path: 'C:\\bin', Node_Options: '--require x', KEEP_ME: '1' };
    const env = agentEnv(false, null, undefined, false, { source, win: true });
    assert.deepEqual(Object.keys(env).sort(), ['KEEP_ME', 'Node_Options', 'Path']);
    const kept = agentEnv(true, null, undefined, false, { source, win: true });
    assert.equal(kept.Anthropic_Api_Key, 'k1', '--use-api-keys keeps them in a chat match');
    const profile = agentEnv(false, null, { CLAUDE_CONFIG_DIR: 'p' }, false, { source: { ...source, claude_config_dir: 'old', Claude_Code_Oauth_Token: 't' }, win: true });
    assert.equal(profile.CLAUDE_CONFIG_DIR, 'p');
    assert.ok(!('claude_config_dir' in profile) && !('Claude_Code_Oauth_Token' in profile) && !('Anthropic_Api_Key' in profile));
    const connector = agentEnv(false, null, undefined, true, { source, win: true });
    assert.deepEqual(Object.keys(connector).sort(), ['KEEP_ME', 'Path'], 'connector runs also drop Node_Options');
    assert.deepEqual(Object.keys(stripLoaders({ node_options: 'a', Ld_Preload: 'b', KEEP: 'c' }, true)), ['KEEP']);
    ok('Windows credential and loader stripping ignores the case of variable names');
  }

  // End to end on this platform's fake CLIs (the .cmd shims on Windows): the task goes on stdin only.
  {
    const r = run(['--auto', '--turns', '1', TASK]);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(r.prompt(1).includes(TASK), 'the task reached Claude unchanged');
    // r.log is args.log: one line per play launch, "<who> <argv as JSON>", written by test/fakes/fake.js.
    // Check it really holds both players' argv before trusting that the task is absent from it.
    const launches = r.log.trim().split('\n').map(line => { const at = line.indexOf(' '); return { who: line.slice(0, at), argv: JSON.parse(line.slice(at + 1)) }; });
    const claude = launches.find(l => l.who === 'claude');
    assert.ok(claude && claude.argv[0] === '-p' && claude.argv.includes('--system-prompt'), r.log);
    for (const l of launches) assert.ok(!l.argv.some(a => a.includes('%PATH%') || a.includes(TASK)), 'the task is not on the command line');
    assert.ok(!r.log.includes('%PATH%'), 'the task is not on the command line');
    ok('a task with % & | ^ and quotes reaches the player on stdin, unchanged');
  }

  // Non-blocking review fixes: doctor ignores a refused optional CLI, players list keeps the refusal
  // reason across named profiles on the same bin, and runMatch only labels e.unresolvable throws.
  {
    const doc = (refuseBin) => spawnSync(process.execPath, ['-e', `
      const runMod = require('./lib/run');
      const refuse = process.argv[1];
      runMod.pinCli = bin => {
        if (bin === refuse) throw Object.assign(new Error('refused ' + bin + ' shim'), { unresolvable: bin + '.cmd' });
        return '/fake/' + bin;
      };
      runMod.runCli = async (bin, args) => {
        if (args[0] === '--version') return { code: 0, stdout: '1.0.0\\n', stderr: '' };
        if (bin === 'claude') return { code: 0, stdout: JSON.stringify({ loggedIn: true, authMethod: 'oauth' }), stderr: '' };
        if (bin === 'codex') return { code: 0, stdout: 'Logged in using ChatGPT\\n', stderr: '' };
        return { code: 0, stdout: '{}', stderr: '' };
      };
      process.argv = [process.execPath, require('path').resolve('bin/spar.js'), 'doctor'];
      require('./bin/spar.js');
    `, refuseBin], { cwd: ROOT, encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } });
    const optDoc = doc('agy');
    assert.equal(optDoc.status, 0, optDoc.stderr);
    assert.match(optDoc.stderr, /· Gemini: refused agy shim/);
    assert.doesNotMatch(optDoc.stderr, /✗ Gemini/);
    const reqDoc = doc('claude');
    assert.equal(reqDoc.status, 1, reqDoc.stderr);
    assert.match(reqDoc.stderr, /✗ Claude: refused claude shim/);

    const phome = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-plist-'));
    if (process.platform !== 'win32') fs.chmodSync(phome, 0o700);
    try {
      const pl = spawnSync(process.execPath, ['-e', `
        const assert = require('assert/strict');
        const runMod = require('./lib/run');
        runMod.pinCli = bin => {
          if (bin === 'claude') throw Object.assign(new Error('refused claude shim'), { unresolvable: 'claude.cmd' });
          return null;
        };
        const { runPlayers } = require('./lib/players');
        (async () => {
          await runPlayers(['add', 'claude', 'work'], () => {});
          const lines = [];
          await runPlayers(['list'], line => lines.push(line));
          assert.ok(lines.includes('claude | claude | subscription sign-in | sign-in unknown | usage unknown | refused claude shim'), lines.join('\\n'));
          assert.ok(lines.includes('claude@work | claude | subscription sign-in | sign-in unknown | usage unknown | refused claude shim'), lines.join('\\n'));
        })().catch(e => { console.error(e); process.exitCode = 1; });
      `], { cwd: ROOT, encoding: 'utf8', env: { ...process.env, HOME: phome, USERPROFILE: phome } });
      assert.equal(pl.status, 0, pl.stderr);
    } finally { fs.rmSync(phome, { recursive: true, force: true }); }

    const runPinThrow = (unresolvable) => spawnSync(process.execPath, ['-e', `
      const runMod = require('./lib/run');
      const isUnresolvable = process.argv[1] === '1';
      runMod.pinCli = () => {
        const err = new Error('pin failure');
        if (isUnresolvable) err.unresolvable = 'claude.cmd';
        throw err;
      };
      process.argv = [process.execPath, require('path').resolve('bin/spar.js'), '--no-history', '--auto', 'x'];
      require('./bin/spar.js');
    `, unresolvable ? '1' : '0'], { cwd: ROOT, input: '', encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } });
    const unres = runPinThrow(true);
    assert.equal(unres.status, 1);
    assert.equal(unres.stderr.trim(), 'pin failure');
    const other = runPinThrow(false);
    assert.equal(other.status, 1);
    assert.match(other.stderr, /Error: pin failure/);
    ok('doctor ignores refused optional CLIs, players list preserves refusal reasons across profiles, and runMatch distinguishes unresolvable throws');
  }
};
