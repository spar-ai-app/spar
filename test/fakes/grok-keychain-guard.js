'use strict';
// Loaded first by every Grok test and by every spar it starts. No test may use the keychain of the person at the
// Mac, or make macOS ask for a password. So /usr/bin/security starts only with a home inside a test folder, whose
// preferences name a throwaway keychain in a test folder too. Outside the sandbox that keychain must be there
// already: without one, macOS can open a window about a missing keychain.
const cp = require('node:child_process'), fs = require('node:fs'), path = require('node:path');
const { fileURLToPath } = require('node:url');
const SECURITY = '/usr/bin/security';
const made = /(?:^|\/)(?:\.home-grok-|spar-grok-app-)[A-Za-z0-9]{6}\//;

function refusal(command, args, options) {
  if (command instanceof URL) command = fileURLToPath(command);
  const direct = command === SECURITY;
  if (!direct && !(command === '/usr/bin/sandbox-exec' && args?.[2] === SECURITY)) return null;
  const home = options?.env?.HOME;
  if (typeof home !== 'string' || !made.test(home + '/')) return 'a home outside the test folder: ' + home;
  let text;
  try { text = fs.readFileSync(path.join(home, 'Library/Preferences/com.apple.security.plist'), 'utf8'); }
  catch { return 'a home without its own keychain preferences: ' + home; }
  const files = [...text.matchAll(/<key>DbName<\/key><string>(.*?)<\/string>/g)].map(match => match[1].replaceAll('&amp;', '&'));
  if (!files.length || !files.every(file => made.test(file) && path.basename(file) === 'grok.keychain-db')) return 'a keychain outside the test folder';
  if (direct && !files.every(file => fs.existsSync(file))) return 'a keychain that is not there';
  return null;
}

for (const name of ['spawn', 'spawnSync', 'execFile', 'execFileSync']) {
  const start = cp[name];
  cp[name] = function (command, args, options, ...rest) {
    const why = refusal(command, args, options);
    if (why) {
      // Shown even when the caller catches it, and the exit code is wrong at the end.
      process.stderr.write('Keychain guard: a test tried to run security with ' + why + '\n');
      process.exitCode = 97;
      process.on('exit', () => { process.exitCode = 97; });
      throw new Error('Keychain guard: ' + why);
    }
    return start.call(this, command, args, options, ...rest);
  };
}
module.exports = { refusal };
