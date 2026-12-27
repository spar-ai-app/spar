'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const proxy = require('./egress-proxy');
const code = 'CT6A_SANDBOX_UNAVAILABLE';
const player = /^(claude|codex)(?:@[a-z0-9-]+)?$/;
const provider = id => id.split('@')[0];
const overrides = new Set();

function failure(id, reason, started = false) {
  return Object.assign(new Error(code + ': ' + id + ' on darwin: ' + reason +
    (started ? '. Match stopped.' : '. No player started.')),
  { expose: true, code, runFailure: code, discardReply: true, playerRefusal: true });
}

// Only bin/spar's terminal parser calls this, after consuming a whole option.
function terminalOverride(option) {
  if (!process.argv.slice(2).includes(option) || !option.startsWith('--allow-unsandboxed-noncode=')) throw new Error('Expected a terminal option.');
  const ids = option.split('=')[1].split(',');
  if (!ids.every(id => player.test(id))) throw new Error('Name Claude or Codex players separated by commas.');
  for (const id of ids) overrides.add(id);
  return [...overrides];
}
// Decided by the binary an id launches, never by whether the id is well formed: a Claude or Codex id
// that fails validation throws instead of returning false, so no caller can start it unconfined.
function required(id) {
  if (process.platform !== 'darwin') return false;
  if (!/^(claude|codex)$/i.test(String(id).split('@')[0].trim())) return false;
  if (typeof id !== 'string' || !player.test(id)) throw failure(String(id), 'invalid account');
  return !overrides.has(id);
}
function privateDir(parent, name) {
  const dir = path.join(parent, name);
  try { fs.mkdirSync(dir, { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') throw error; }
  const s = fs.lstatSync(dir);
  if (!s.isDirectory() || s.uid !== process.getuid() || (s.mode & 0o077)) throw new Error('Unsafe directory');
  return dir;
}
const state = home => privateDir(fs.realpathSync(home), '.spar-sandbox');
const passPath = (id, home) => path.join(state(home), provider(id) + '.gate.json');
function environment(scratch, port, credentials) {
  const home = path.join(scratch, 'home');
  const url = 'http://127.0.0.1:' + port;
  return { HOME: home, TMPDIR: scratch, XDG_CONFIG_HOME: path.join(home, '.config'),
    PATH: '/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin:/usr/local/bin', LANG: 'en_US.UTF-8',
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'credential.helper', GIT_CONFIG_VALUE_0: '', GIT_TERMINAL_PROMPT: '0',
    GIT_ASKPASS: '/usr/bin/false', HTTPS_PROXY: url, HTTP_PROXY: url, ...credentials };
}

// Seatbelt does not mediate kern.procargs or kern.procargs2 on macOS 26.
// Keep runtime reads separate from execution so children cannot launch FFI interpreters.
const tools = ['/bin/sh', '/bin/bash', '/bin/zsh', '/bin/dash', '/usr/bin/env', '/usr/bin/true',
  '/usr/bin/false', '/bin/cat', '/bin/ls', '/bin/echo', '/usr/bin/uname', '/usr/bin/sw_vers',
  '/usr/bin/head', '/usr/bin/tail', '/usr/bin/grep', '/usr/bin/sed', '/usr/bin/awk', '/usr/bin/which',
  '/usr/bin/curl', '/usr/bin/git', '/Library/Developer/CommandLineTools/usr/bin/git'];
const sysctlNames = ['kern.osversion', 'kern.osrelease', 'kern.ostype', 'kern.osproductversion',
  'kern.osproductversioncompat', 'kern.osvariant_status', 'kern.version', 'kern.hostname', 'kern.boottime',
  'kern.argmax', 'kern.ngroups', 'kern.usrstack64', 'kern.secure_kernel', 'kern.hv_vmm_present',
  'kern.clockrate', 'kern.iossupportversion', 'kern.tcsm_available', 'kern.tcsm_enable',
  'sysctl.proc_cputype', 'sysctl.proc_native', 'sysctl.proc_translated', 'vm.loadavg', 'vm.swapusage',
  'security.mac.lockdown_mode_state'];
const sysctlPrefixes = ['hw.', 'machdep.cpu.', 'kern.maxfiles', 'kern.maxproc', 'net.routetable.'];
const sysctls = [...sysctlNames.map(n => '(sysctl-name ' + JSON.stringify(n) + ')'),
  ...sysctlPrefixes.map(n => '(sysctl-name-prefix ' + JSON.stringify(n) + ')')].join(' ');

const RUNTIME = ['/System', '/usr', '/bin', '/sbin', '/Library', '/opt/homebrew', '/private/var/select',
  '/private/etc/ssl', '/dev/fd'];
const READABLE = ['/dev/random', '/dev/urandom', '/dev/zero', '/private/etc/hosts', '/private/etc/ssl/cert.pem'];

function profile({ home, scratch, port, files, codex, offline = false }) {
  const quote = p => {
    if (!path.isAbsolute(p) || /[\x00-\x1f\u2028\u2029]/.test(p) || path.resolve(p) === '/') throw new Error('Unsafe sandbox path');
    return JSON.stringify(p);
  };
  if (!offline && (!Number.isInteger(port) || port < 1 || port > 65535)) throw new Error('Invalid proxy port');
  const sub = p => '(subpath ' + quote(p) + ')';
  const lit = p => '(literal ' + quote(p) + ')';
  const work = [scratch, ...(codex ? [codex] : [])];
  const writable = work.map(sub).join(' ');
  const runtime = RUNTIME;
  const readable = READABLE;
  // Node lstats each parent during realpath. Root already has a literal grant for dyld.
  const ancestors = new Set();
  for (const p of [...runtime, ...readable, '/dev/null', ...tools, ...files, ...work]) {
    for (let dir = path.posix.dirname(p); dir !== '/' && dir !== '.'; dir = path.posix.dirname(dir)) {
      if (dir !== home || work.some(w => w.startsWith(home + '/'))) ancestors.add(dir);
    }
  }
  return [
    '(version 1)', '(deny default)', '(allow process-fork)', '(allow signal (target same-sandbox))',
    '(allow process-info* (target same-sandbox))', '(allow sysctl-read ' + sysctls + ')',
    '(allow file-read* ' + runtime.map(sub).join(' ') + ')',
    '(allow process-exec ' + tools.map(lit).join(' ') + ')',
    // dyld reads the root directory listing at every process start on current macOS; without this even
    // /usr/bin/true aborts (SIGABRT). literal "/" allows only that listing, nothing beneath it.
    '(allow file-read* (literal "/") ' + readable.map(lit).join(' ') + ')',
    '(allow file-read* file-write* (literal "/dev/null"))',
    '(allow mach-lookup (global-name "com.apple.trustd") (global-name "com.apple.trustd.agent") (global-name "com.apple.system.logger"))',
    '(deny mach-lookup (global-name "com.apple.SecurityServer") (global-name "com.apple.securityd") (global-name "com.apple.security.agent"))',
    '(deny file-read* process-exec ' + sub(home) + ' (subpath "/Library/Keychains"))',
    '(allow file-read-metadata ' + [...ancestors].map(lit).join(' ') + ')',
    '(allow file-read* process-exec ' + files.map(lit).join(' ') + ')',
    '(allow file-read* file-write* ' + writable + ')',
    '(deny file-map-executable ' + writable + ' (subpath "/private/tmp") (subpath "/private/var/folders"))',
    '(deny process-exec ' + writable + ' (subpath "/private/tmp") (regex #"/(gh|security|git-credential-[^/]*|osascript)$"))',
    '(deny network*)', offline ? '' : '(allow network-outbound (remote ip "localhost:' + port + '"))'
  ].join('\n');
}

function flags(bin, args, web) {
  const a = [...args];
  if (bin === 'claude' && a.includes('-p')) {
    const deny = ['Bash', 'Edit', 'Write', ...(!web ? ['WebSearch', 'WebFetch'] : [])];
    const i = a.indexOf('--disallowedTools');
    if (i < 0) a.push('--disallowedTools', deny.join(','));
    else a[i + 1] += ',' + deny.join(',');
    const j = a.indexOf('--settings');
    const settings = j < 0 ? {} : JSON.parse(a[j + 1]);
    settings.disableAllHooks = true;
    settings.enabledPlugins = {};
    settings.permissions ??= {};
    settings.permissions.deny = [...(settings.permissions.deny ?? []), 'Read(//' + os.homedir().slice(1) + '/**)', 'Edit(//' + os.homedir().slice(1) + '/**)'];
    if (j < 0) a.push('--settings', JSON.stringify(settings));
    else a[j + 1] = JSON.stringify(settings);
  }
  if (bin === 'codex') {
    const at = a.indexOf('exec');
    if (at >= 0 && !a.includes('--help')) {
      const extra = [];
      if (!a.includes('--ignore-user-config')) extra.push('--ignore-user-config');
      if (!a.includes('-s') && !a.includes('--sandbox') && !a.includes('sandbox_mode=read-only')) extra.push('--sandbox', 'read-only');
      if (!web && !a.some(v => v.startsWith('web_search='))) extra.push('-c', 'web_search=disabled');
      a.splice(at + (a[at + 1] === 'resume' ? 2 : 1), 0, ...extra);
    }
    const store = a.findIndex(v => v.startsWith('cli_auth_credentials_store='));
    if (store >= 0) a[store] = 'cli_auth_credentials_store=file';
    else a.unshift('-c', 'cli_auth_credentials_store=file');
  }
  return a;
}

function identity(id) {
  const bin = provider(id);
  if (!player.test(id) || !proxy.manifest[bin]?.length) throw failure(id, 'missing provider manifest');
  const command = fs.realpathSync(require('./run').which(bin));
  const files = [command];
  // The npm Codex shim selects a separate native executable. Pin the native build directly.
  const fd = fs.openSync(command, 'r');
  const head = Buffer.alloc(128);
  try { fs.readSync(fd, head); } finally { fs.closeSync(fd); }
  if (/^#!.*\bnode\b/.test(head.toString().split('\n')[0])) {
    if (bin === 'codex') {
      const arch = process.arch === 'arm64' ? 'aarch64' : 'x86_64';
      const vendor = arch + '-apple-darwin/codex/codex';
      const pkg = path.dirname(path.dirname(command));
      const dep = '@openai/codex-darwin-' + process.arch;
      const native = [path.join(pkg, 'vendor', vendor), path.join(pkg, 'node_modules', dep, 'vendor', vendor),
        path.join(path.dirname(pkg), 'codex-darwin-' + process.arch, 'vendor', vendor)].find(f => fs.existsSync(f));
      if (!native) throw failure(id, 'cannot pin the native Codex build');
      files[0] = fs.realpathSync(native);
    } else files.unshift(fs.realpathSync(process.execPath));
  } else if (head.toString().startsWith('#!')) {
    if (bin !== 'codex' || !/^exec "\$bin_dir\/\.\.\/CodexCLI\.app\/Contents\/MacOS\/codex" "\$@"$/m.test(fs.readFileSync(command, 'utf8'))) {
      throw failure(id, 'cannot pin the launcher');
    }
    try {
      const app = path.join(path.dirname(command), '..', 'CodexCLI.app');
      const native = fs.realpathSync(path.join(app, 'Contents', 'MacOS', 'codex'));
      if (!native.startsWith(fs.realpathSync(app) + path.sep) || !fs.statSync(native).isFile()) throw new Error();
      const two = Buffer.alloc(2);
      const file = fs.openSync(native, 'r');
      try { fs.readSync(file, two); } finally { fs.closeSync(file); }
      if (two.toString() === '#!') throw new Error();
      files[0] = native;
    } catch { throw failure(id, 'cannot pin the launcher'); }
  }
  const hash = crypto.createHash('sha256').update(os.release()).update(os.version()).update(JSON.stringify(files));
  // macOS kills a Codex program copied out of its app, so the pin covers the whole app bundle.
  const bundle = bin === 'codex' ? /^(.+\.app)\/Contents\/MacOS\/[^/]+$/.exec(files.at(-1))?.[1] : undefined;
  let pinned = files;
  if (bundle) {
    try {
      const entries = require('./ct6c/owner').bundleEntries(bundle);
      hash.update(JSON.stringify(entries));
      pinned = entries.filter(e => e.type === 'file').map(e => path.join(bundle, e.rel));
    } catch { throw failure(id, 'cannot pin the app bundle'); }
  }
  for (const f of [...pinned, __filename, require.resolve('./egress-proxy'), require.resolve('./agents'),
    require.resolve('./connector-recipes'), require.resolve('./run')]) {
    const file = fs.openSync(f, 'r');
    const buf = Buffer.alloc(1024 * 1024);
    try {
      let n;
      while ((n = fs.readSync(file, buf)) > 0) hash.update(buf.subarray(0, n));
    } finally { fs.closeSync(file); }
  }
  return { files, ...(bundle ? { bundle } : {}), digest: hash.digest('hex') };
}

function checkGate(id, home = os.homedir()) {
  try {
    const file = passPath(id, home);
    const s = fs.lstatSync(file);
    if (!s.isFile() || s.uid !== process.getuid() || (s.mode & 0o077)) throw new Error();
    const record = JSON.parse(fs.readFileSync(file, 'utf8'));
    const current = identity(id);
    if (record.digest === current.digest && record.passed === true && typeof record.version === 'string' && record.version) {
      return { ...current, version: record.version };
    }
  } catch (error) { if (error.code === code) throw error; }
  throw failure(id, 'release gate has not passed');
}
function preflightNonCode(ids) {
  const roster = [...ids];
  for (const id of roster) {
    const bin = provider(String(id)).trim().toLowerCase();
    if (bin === 'gemini' || bin === 'agy') throw failure(bin, 'invalid account');
  }
  for (const id of roster) if (required(id)) checkGate(id);
}

// Points every file the player reads into the run's input folder and every file it writes into its
// output folder. The launcher refuses any path argument outside those two folders.
function stage(args, paths, options) {
  const a = [...args];
  if (options.outputFile) a[a.indexOf('-o') + 1] = path.join(paths.out, 'reply');
  if (options.attachment) {
    const local = path.join(paths.in, 'image' + path.extname(options.attachment).toLowerCase().replace(/[^.a-z0-9]/g, ''));
    fs.copyFileSync(options.attachment, local, fs.constants.COPYFILE_EXCL);
    fs.chmodSync(local, 0o640);
    a[a.indexOf('--image') + 1] = local;
  }
  if (options.persona) {
    const file = path.join(paths.in, 'persona.md');
    fs.writeFileSync(file, options.persona, { flag: 'wx', mode: 0o640 });
    fs.chmodSync(file, 0o640);
    const i = a.findIndex(v => v.startsWith('model_instructions_file='));
    a[i] = 'model_instructions_file=' + JSON.stringify(file);
  }
  return a;
}

async function spawnNonCode(bin, args, options, launch) {
  const id = options.account || options.playerId || bin;
  if (provider(id) !== bin || !player.test(id)) throw failure(bin, 'invalid account');
  const pin = checkGate(id);
  return confined(id, pin, args, options, launch);
}

// CT-6c: every confined player runs as a pool user through the root-owned launcher, never as the owner.
async function confined(id, pin, args, options, launch, audit, site) {
  const bin = provider(id);
  const owner = require('./ct6c/owner');
  let proxyServer, child, lost, started = false;
  let reason = 'proxy could not start';
  const nowhere = new Set();
  try {
    proxyServer = await proxy.start(proxy.manifest[bin], () => {
      lost = failure(id, 'proxy stopped', started);
      // Closing the lifeline makes the launcher stop the player and clean up; see runCli.
      if (child) {
        child.stdin?.destroy();
        setTimeout(() => { if (child.exitCode === null && child.signalCode === null) require('./run').killTree(child); }, 15000).unref();
      }
    }, audit, { nowhere: name => nowhere.add(name) });
    reason = 'player launcher could not start';
    const done = await owner.run({ provider: bin, account: id.split('@')[1], pin, port: proxyServer.port, web: options.web, input: options.input,
      site, launch, outputs: options.outputFile ? ['reply'] : [],
      options: { ...options, onChild(c) { child = c; started = true; options.onChild?.(c); } },
      stage: paths => stage(flags(bin, args, options.web), paths, options) });
    const result = done.result;
    if (lost) throw lost;
    if (result.code !== 0 && /^(spar-player-launch|sandbox-exec):/m.test(result.stderr)) throw failure(id, 'player launcher refused the run', true);
    if (nowhere.size && result.code !== 0 && !options.signal?.aborted) throw failure(id, (options.web ? 'web-enabled ' : '') + 'run failed through the provider proxy. There is no public address for ' + [...nowhere].join(', ') + '. Check the DNS, VPN or filter settings of this Mac', true);
    if (options.web && result.code !== 0 && !options.signal?.aborted) {
      throw failure(id, 'web-enabled run failed through the provider proxy', true);
    }
    if (options.outputFile && done.files.reply !== null) result.confinedReply = done.files.reply;
    return result;
  } catch (error) {
    if (lost) throw lost;
    if (error instanceof owner.NotReady) throw failure(id, error.message, started);
    if (started || error.code === code || error.overage || options.signal?.aborted) throw error;
    throw failure(id, error.retired ? reason + '; ' + error.retired : reason);
  } finally {
    proxyServer?.close();
  }
}
module.exports = { required, preflightNonCode, spawnNonCode, checkGate, profile, environment, flags,
  identity, passPath, confined, terminalOverride, tools, sysctls, RUNTIME, READABLE };
