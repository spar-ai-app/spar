'use strict';
// Lets test/grok.js check spar's own logic where macOS sandbox-exec and security do not exist. Isolation
// itself is only tested on macOS, with the real programs.
const cp = require('node:child_process'), fs = require('node:fs'), path = require('node:path');
const windows = process.platform === 'win32';
Object.defineProperty(process, 'platform', { value: 'darwin' });
if (windows) {
  // Present the temporary drive as a POSIX root for Cursor paths and PATH lookup.
  const unix = file => file.replaceAll('\\', '/').replace(/^[a-z]:/i, '');
  process.chdir(path.parse(process.env.HOME).root);
  process.env.PATH = unix(process.env.PATH);
  process.getuid = () => 0;
  // spar's locks, as a Mac sees them. They ask for O_NOFOLLOW, which Windows does not have and whose value
  // its open ignores. A folder renamed onto a held lock fails there with EPERM, on a Mac with ENOTEMPTY.
  fs.constants.O_NOFOLLOW = 0x20000;
  const rename = fs.renameSync;
  fs.renameSync = (from, to) => {
    try { return rename(from, to); }
    catch (error) {
      if (error.code === 'EPERM' && fs.lstatSync(from).isDirectory()) error.code = 'ENOTEMPTY';
      throw error;
    }
  };
  // On Windows path.win32 is path itself. Without a copy the lines below would also take the drive from the path of
  // whoami.exe and icacls.exe, and spar's real check of a private folder could not start them.
  path.win32 = { ...path };
  for (const name of ['join', 'dirname']) {
    const native = path[name];
    path[name] = (...args) => unix(native(...args));
  }
  for (const name of ['lstatSync', 'statSync', 'fstatSync']) {
    const native = fs[name];
    fs[name] = (...args) => {
      const stat = native(...args);
      if (stat && typeof stat.mode === 'number') stat.mode &= ~0o077;
      return stat;
    };
  }
}
const { spawn, spawnSync } = cp;
const saved = path.join(process.env.HOME, 'made-up-login-items');
cp.spawn = (command, args, options) => command === '/usr/bin/sandbox-exec' ? spawn(windows ? process.execPath : args[2], args.slice(3), options) : spawn(command, args, options);
cp.spawnSync = (command, args, options) => {
  const direct = command === '/usr/bin/security';
  if (!direct && !(command === '/usr/bin/sandbox-exec' && args[2] === '/usr/bin/security')) return spawnSync(command, args, options);
  const input = options.input ?? '';
  const ok = { status: 0, stdout: '', stderr: '' };
  if (direct && input.startsWith('add-generic-password')) { fs.writeFileSync(saved, / -w (\S+)/.exec(input)[1]); return ok; }
  if (direct) return fs.existsSync(saved) ? { ...ok, stdout: fs.readFileSync(saved, 'utf8') } : { ...ok, status: 44 };
  const file = /"(.*)"/.exec(input)[1];
  const secret = / -p (\S+)/.exec(input)?.[1];
  // grok-cursor.js keeps its token on a second line.
  if (input.startsWith('create-keychain')) fs.writeFileSync(file, 'made-up ' + secret);
  if (input.startsWith('unlock-keychain') && fs.readFileSync(file, 'utf8').split('\n')[0] !== 'made-up ' + secret) return { ...ok, status: 51 };
  return ok;
};
