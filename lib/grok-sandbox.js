'use strict';

// The macOS sandbox around every cursor-agent launch: sign-in, model list, chat turns and the probe.
// Everything is denied unless listed. The only programs that can start are Cursor's own bundled node and
// /usr/bin/security, which Cursor uses to read its sign-in. The only keychain file in reach is Grok's own.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');

const SECURITY = '/usr/bin/security';
const READ_FOLDERS = ['/usr/lib', '/usr/share', '/System/Library', '/System/Cryptexes', '/System/Volumes/Preboot/Cryptexes',
  '/private/var/db/timezone'];
const READ_FILES = ['/', SECURITY, '/private/etc/hosts', '/private/etc/resolv.conf', '/dev/null', '/dev/random', '/dev/urandom'];
const LINKS = ['/etc', '/var', '/tmp', '/dev', '/private', '/private/etc', '/private/var', '/private/tmp', '/System', '/System/Volumes'];
// security talks to securityd through this service. A live run without it cannot read the sign-in.
const MACH = ['com.apple.SecurityServer'];
// Never startable, whatever the rules above say.
const DENY_EXEC = ['/usr/bin/curl', '/usr/bin/ssh', '/usr/bin/nc', '/usr/bin/python3', '/bin/sh', '/bin/bash', '/bin/zsh', '/bin/dash'];

// Cursor's own rules, written to the private home of every turn. They are the first layer, never the boundary.
const RULES = ['Shell(*)', 'Shell(**)', 'Read(**)', 'Read(/**)', 'Write(**)', 'Write(/**)', 'Mcp(*:*)', 'WebFetch(*)'];

function quote(file) {
  if (typeof file !== 'string' || !path.isAbsolute(file) || /[\x00-\x1f\x7f\u2028\u2029]/.test(file)) {
    throw new Error('Unsafe Cursor sandbox path.');
  }
  return JSON.stringify(file);
}

function profile({ install, home, work, keychains, port }) {
  if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535)) throw new Error('Invalid proxy port.');
  const agents = require('./agents');
  const literal = file => '(literal ' + quote(file) + ')';
  const subpath = file => {
    if (path.resolve(file) === '/') throw new Error('Unsafe Cursor sandbox path.');
    return '(subpath ' + quote(file) + ')';
  };
  const writable = [home, work, keychains];
  const parents = new Set(LINKS);
  for (const file of [install, ...writable]) {
    for (let dir = path.dirname(file); dir !== '/'; dir = path.dirname(dir)) parents.add(dir);
  }
  const denied = [...agents.GEMINI_CODE_DENY_EXEC.filter(file => file !== SECURITY), ...DENY_EXEC];
  return [
    '(version 1)', '(deny default)',
    '(allow process-fork)', '(allow signal (target same-sandbox))', '(allow process-info* (target same-sandbox))',
    '(allow sysctl-read ' + require('./confine-mac').sysctls + ')',
    // macOS names its temporary keychain files with this value, so a token refresh fails without it.
    '(allow sysctl-read (sysctl-name "security.mac.sandbox.sentinel"))',
    '(allow file-read* ' + [...READ_FILES.map(literal), ...[...READ_FOLDERS, install, ...writable].map(subpath)].join(' ') + ')',
    '(allow file-read-metadata ' + [...parents].map(literal).join(' ') + ')',
    '(allow file-write* ' + [literal('/dev/null'), ...writable.map(subpath)].join(' ') + ')',
    '(allow process-exec ' + [path.join(install, 'node'), SECURITY].map(literal).join(' ') + ')',
    '(allow mach-lookup ' + MACH.map(name => '(global-name ' + JSON.stringify(name) + ')').join(' ') + ')',
    '(allow system-socket)',
    ...(port ? ['(allow network-outbound (remote tcp "localhost:' + port + '"))'] : []),
    '(deny file-map-executable ' + writable.map(subpath).join(' ') + ')',
    '(deny process-exec ' + [...writable.map(subpath), ...denied.map(literal),
      ...agents.GEMINI_CODE_DENY_EXEC_REGEX.map(text => '(regex ' + JSON.stringify(text) + ')')].join(' ') + ')',
  ].join('\n');
}

// The official install keeps node and index.js together in one folder per version. spar starts that node
// directly, so no shell is needed. Any other layout is refused.
function bundle(command) {
  const install = path.dirname(command);
  const official = path.dirname(install).endsWith('/cursor-agent/versions');
  const file = name => fs.lstatSync(path.join(install, name), { throwIfNoEntry: false })?.isFile();
  if (!official || !file('node') || !file('index.js')) {
    throw new Error('Grok needs the official cursor-agent install. Reinstall cursor-agent, then try again.');
  }
  return { install, launch: { command: path.join(install, 'node'), prefix: [path.join(install, 'index.js')] } };
}

// Every file cursor-agent loads. An update or a changed file gives another value.
function fingerprint(install) {
  const hash = createHash('sha256');
  const buffer = Buffer.alloc(1024 * 1024);
  const root = fs.realpathSync(install);
  // Each line is one JSON array. File contents have their own fixed-size digest.
  const add = (...fields) => hash.update(JSON.stringify(fields) + '\n');
  function walk(dir) {
    for (const bytes of fs.readdirSync(dir, { encoding: 'buffer' }).sort(Buffer.compare)) {
      const name = bytes.toString();
      if (!bytes.equals(Buffer.from(name))) throw new Error('A Cursor filename is not valid UTF-8.');
      const file = path.join(dir, name);
      const relative = path.relative(root, file);
      const stat = fs.lstatSync(file);
      if (stat.isDirectory()) {
        add(relative, 'folder');
        walk(file);
      } else if (stat.isSymbolicLink()) {
        let target;
        try { target = fs.realpathSync.native(file); }
        catch { throw new Error('spar could not check a link in the Cursor install folder.'); }
        if (target !== root && !target.startsWith(root + path.sep)) throw new Error('A Cursor link leads outside its install folder.');
        add(relative, 'link', fs.readlinkSync(file));
      } else if (stat.isFile()) {
        const content = createHash('sha256');
        const fd = fs.openSync(file, 'r');
        try {
          let length;
          while ((length = fs.readSync(fd, buffer)) > 0) content.update(buffer.subarray(0, length));
        } finally { fs.closeSync(fd); }
        add(relative, 'file', content.digest('hex'));
      } else throw new Error('The Cursor install contains a special file.');
    }
  }
  walk(root);
  return hash.digest('hex');
}

function environment(home, port) {
  const url = 'http://127.0.0.1:' + port;
  const proxy = port ? { HTTPS_PROXY: url, HTTP_PROXY: url, https_proxy: url, http_proxy: url } : {};
  return { ...proxy, HOME: home, TMPDIR: path.join(home, 'tmp'), PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LANG: 'en_US.UTF-8', NO_COLOR: '1',
    NO_OPEN_BROWSER: '1', CURSOR_INVOKED_AS: 'cursor-agent' };
}

// Never name it login.keychain-db: macOS checks the password of any file with that name against the
// person's own login, so spar could not unlock it.
const KEYCHAIN = 'grok.keychain-db';

// Makes Grok's keychain the default and only one for a private home. This is the file that
// "security default-keychain -s" would write. spar never runs that command, so your own list cannot change.
function keychainPreferences(keychains) {
  const file = path.join(keychains, KEYCHAIN).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const entry = '<dict><key>DbName</key><string>' + file + '</string>' +
    '<key>GUID</key><string>{87191ca3-0fc9-11d4-849a-000502b52122}</string>' +
    '<key>SubserviceId</key><integer>0</integer><key>SubserviceType</key><integer>6</integer></dict>';
  return '<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict><key>DLDBSearchList</key><array>' + entry +
    '</array><key>DefaultKeychain</key><array>' + entry + '</array></dict></plist>\n';
}

// A fresh home and empty work folder in base. The home points at Grok's keychain folder, so the sign-in
// and its refreshes last while everything else Cursor writes is removed after the turn.
function turnFolders(base, keychains, { rules = true } = {}) {
  const home = path.join(base, 'home');
  const work = path.join(base, 'work');
  for (const dir of [home, path.join(home, 'tmp'), path.join(home, 'Library'), path.join(home, 'Library/Preferences'), path.join(home, '.cursor'), work]) {
    fs.mkdirSync(dir, { mode: 0o700 });
  }
  fs.writeFileSync(path.join(home, 'Library/Preferences/com.apple.security.plist'), keychainPreferences(keychains), { mode: 0o600, flag: 'wx' });
  fs.writeFileSync(path.join(home, '.cursor/cli-config.json'), JSON.stringify(config(rules)), { mode: 0o600, flag: 'wx' });
  return { home, work };
}

function config(rules) {
  return { version: 1, network: { useHttp1ForAgent: true }, editor: { vimMode: false }, approvalMode: 'allowlist',
    permissions: { allow: [], deny: rules ? RULES : [] } };
}

// What a probe pass is tied to besides the version: this macOS, the sandbox, the rules and the launch.
function recipeId(details) {
  const port = 12345; // Fixed sample for the random listener.
  const template = profile({ port, install: '/__install__', home: '/__home__', work: '/__work__', keychains: '/__keychains__' });
  const system = process.platform + '-' + os.release().split('.')[0];
  return 'grok-' + createHash('sha256').update(JSON.stringify({ template, host: require('./grok-proxy').HOST, config: config(true),
    environment: environment('/__home__', port), system, details }))
    .digest('hex').slice(0, 16);
}

module.exports = { READ_FILES, READ_FOLDERS, SECURITY, KEYCHAIN, RULES, profile, bundle, fingerprint, environment, turnFolders, recipeId };
