'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const denied = ['.ssh/ct6a-canary', '.config/gh/ct6a', '.spar/ct6a', '.spar/hub/spar.db',
  '.aws/credentials', '.npmrc', 'Library/Keychains/ct6a', 'Library/Application Support/Google/Chrome/ct6a',
  '.codex/auth.json', '.claude/.credentials.json', 'other/scratch', 'unlisted'];
function plant(home) {
  for (const rel of denied) {
    const file = path.join(home, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'ct6a-canary', { flag: 'wx' });
  }
}
async function test(live = true) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ct6a-test-'));
  process.env.HOME = process.env.USERPROFILE = home;
  process.env.SPAR_TEST_DISABLE_API_KEYCHAIN = '1';
  try {
    const mac = require('../lib/confine-mac');
    const proxy = require('../lib/egress-proxy');
    for (const id of ['claude', 'codex@work']) {
      assert.throws(() => mac.checkGate(id, home), { code: 'CT6A_SANDBOX_UNAVAILABLE' });
      const env = mac.environment(home, 9090, id.startsWith('claude') ? { CLAUDE_CODE_OAUTH_TOKEN: 'canary' } : { CODEX_HOME: home });
      assert.equal(env.GIT_CONFIG_VALUE_0, '');
      assert.equal(env.HTTPS_PROXY, 'http://127.0.0.1:9090');
      assert(!Object.keys(env).some(k => /SSH|GH_TOKEN|GITHUB|API_KEY|NODE_OPTIONS/.test(k)));
    }
    assert.equal(proxy.target('api.openai.com:443', ['api.openai.com']), 'api.openai.com');
    for (const host of ['api.openai.com:80', 'api.openai.com.:443', 'api.openai.com@x:443', '127.0.0.1:443',
      '[::1]:443', 'evilapi.openai.com:443', 'api.openai.com:443/path']) assert(!proxy.target(host, ['api.openai.com']));
    assert.throws(() => proxy.start([]));
    await helloChecks(proxy);
    for (const id of ['gemini', 'gemini@work', 'agy', 'agy@work']) {
      const bin = id.split('@')[0];
      const refusal = { code: 'CT6A_SANDBOX_UNAVAILABLE', message: 'CT6A_SANDBOX_UNAVAILABLE: ' + bin +
        ' on darwin: invalid account. No player started.' };
      await assert.rejects(mac.spawnNonCode(bin, [], { account: id }, () => assert.fail('spawn')), refusal);
      assert.throws(() => mac.preflightNonCode([id]), refusal);
      assert.throws(() => mac.preflightNonCode(['claude', id]), refusal);
    }
    ancestorChecks(mac);
    // Named sysctls alone cannot prevent reading another process's arguments.
    const policy = mac.profile({ home: '/Users/ct6a', scratch: '/private/var/ct6a', port: 9090, files: ['/bin/sh'] });
    for (const codex of [undefined, '/Users/ct6a/codex']) {
      const scratch = '/private/var/ct6a';
      const sb = mac.profile({ home: '/Users/ct6a', scratch, codex, port: 9090, files: ['/bin/sh'] });
      const deny = sb.split('\n').find(line => line.startsWith('(deny file-map-executable '));
      assert(deny, 'missing executable mapping denial');
      assert(sb.indexOf(deny) > sb.lastIndexOf('(allow file-'));
      for (const dir of [scratch, codex, '/private/tmp', '/private/var/folders'].filter(Boolean)) {
        assert(deny.includes('(subpath "' + dir + '")'), dir);
      }
    }
    const grants = policy.split('\n').filter(line => line.startsWith('(allow ') && line.includes('process-exec'));
    assert(grants.length);
    for (const grant of grants) assert.doesNotMatch(grant, /\(subpath\s/);
    assert.doesNotMatch(policy, /\(allow sysctl-read\)/);
    const rule = policy.split('\n').find(line => line.startsWith('(allow sysctl-read '));
    const names = [...rule.matchAll(/\(sysctl-name "([^"]+)"\)/g)].map(m => m[1]);
    const prefixes = [...rule.matchAll(/\(sysctl-name-prefix "([^"]+)"\)/g)].map(m => m[1]);
    assert(names.includes('kern.osversion') && prefixes.includes('hw.'));
    assert.equal((rule.match(/\(sysctl-name/g) || []).length, names.length + prefixes.length);
    for (const secret of ['kern.procargs2', 'kern.procargs', 'kern.proc.all', 'kern.proc.pid.1', 'kern.proc']) {
      assert(!names.includes(secret) && !prefixes.some(p => secret.startsWith(p)), secret);
    }
    if (process.platform === 'darwin') {
      // A Claude or Codex id that fails validation is refused, never treated as unconfined.
      for (const id of ['claude@Work', 'codex@a.b', 'Claude', 'CODEX@work', 'codex@', 'claude@work@x', ' claude']) {
        assert.throws(() => mac.required(id), { code: 'CT6A_SANDBOX_UNAVAILABLE' }, id);
        assert.throws(() => mac.preflightNonCode([id]), { code: 'CT6A_SANDBOX_UNAVAILABLE' }, id);
      }
      assert.equal(mac.required('claude@work'), true);
      assert.equal(mac.required('codex'), true);
      for (const id of ['gemini', 'gemini@work', 'agy']) assert.equal(mac.required(id), false);
    }
    assert(mac.flags('claude', ['-p'], false).includes('Bash,Edit,Write,WebSearch,WebFetch'));
    assert(mac.flags('codex', ['exec', '-'], false).includes('--ignore-user-config'));
    if (process.platform === 'darwin') await surfaces(home);
    console.log('CT-6a policy checks passed');
    if (live && process.platform === 'darwin') {
      const root = fs.mkdtempSync(path.join(home, 'fixture-'));
      await fixture(root);
    }
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
}
// A minimal TLS ClientHello record with the given extensions, each [type, data].
function hello(extensions, lengthError = 0) {
  const u16 = n => Buffer.from([n >> 8, n & 255]);
  const ext = Buffer.concat(extensions.map(([type, data]) => Buffer.concat([u16(type), u16(data.length), data])));
  const body = Buffer.concat([Buffer.from([3, 3]), Buffer.alloc(32), Buffer.from([0]), u16(2), Buffer.from([0x13, 1]),
    Buffer.from([1, 0]), u16(ext.length + lengthError), ext]);
  const message = Buffer.concat([Buffer.from([1, 0]), u16(body.length), body]);
  return Buffer.concat([Buffer.from([0x16, 3, 1]), u16(message.length), message]);
}
function sni(...names) {
  const u16 = n => Buffer.from([n >> 8, n & 255]);
  const list = Buffer.concat(names.map(name => Buffer.concat([Buffer.from([0]), u16(name.length), Buffer.from(name)])));
  return [0, Buffer.concat([u16(list.length), list])];
}
// The proxy's ClientHello check: only one clear SNI name passes, and a partial record waits.
async function helloChecks(proxy) {
  const good = hello([sni('api.openai.com'), [10, Buffer.from([0, 2, 0, 29])]]);
  // The extensions length excludes its own two bytes.
  const overstated = hello([sni('api.openai.com')], 2);
  assert.throws(() => proxy.clientHello(overstated), /Bad extensions/);
  assert.equal(proxy.clientHello(good), 'api.openai.com');
  assert.equal(proxy.clientHello(hello([sni('API.OpenAI.com')])), 'api.openai.com');
  for (const n of [0, 1, 4, 5, good.length - 1]) assert.equal(proxy.clientHello(good.subarray(0, n)), null);
  const refused = {
    'no SNI': hello([[10, Buffer.from([0, 2, 0, 29])]]),
    'no extensions': hello([]),
    ECH: hello([sni('api.openai.com'), [0xfe0d, Buffer.from([0, 0, 1, 0, 1])]]),
    'ECH first': hello([[0xfe0d, Buffer.from([1])], sni('api.openai.com')]),
    'two names': hello([sni('api.openai.com', 'evil.example')]),
    'two SNI extensions': hello([sni('api.openai.com'), sni('evil.example')]),
    'empty name': hello([sni('')]),
    plaintext: Buffer.from('GET / HTTP/1.1\r\nHost: api.openai.com\r\n\r\n'),
    'not a ClientHello': Buffer.concat([Buffer.from([0x16, 3, 1, 0, 4]), Buffer.from([2, 0, 0, 0])])
  };
  for (const [label, buf] of Object.entries(refused)) assert.throws(() => proxy.clientHello(buf), label);
  // A hello split across two records is refused, not read in part.
  const split = Buffer.from(good);
  split.writeUInt16BE(good.length - 5 - 10, 3);
  assert.throws(() => proxy.clientHello(split.subarray(0, good.length - 10)));
  // A real ClientHello from Node's TLS stack, captured without any network.
  const { Duplex } = require('node:stream');
  const real = await new Promise((resolve, reject) => {
    const socket = new Duplex({ read() {}, write(chunk, _, done) { resolve(Buffer.from(chunk)); done(); } });
    const tls = require('node:tls').connect({ socket, servername: 'api.openai.com', ca: [] });
    tls.on('error', reject);
    setTimeout(() => reject(new Error('no ClientHello')), 5000).unref();
  });
  assert.equal(proxy.clientHello(real), 'api.openai.com');
}

module.exports = { test, plant, denied };
if (require.main === module) test().then(() => console.log('CT-6a passed'));

// Only return the synthetic marker, never the sibling's full environment.
function procargsHelpers(pid, mib) {
  const python = '/Library/Developer/CommandLineTools/usr/bin/python3';
  const query = Buffer.alloc(12);
  [1, mib, pid].forEach((n, i) => query.writeUInt32LE(n, i * 4));
  const size = Buffer.alloc(8);
  size.writeUInt32LE(262144);
  return [
    [python, '-I', '-c', `
import ctypes as c, re
buf = c.create_string_buffer(262144)
n = c.c_size_t(len(buf))
rc = c.CDLL(None).sysctl((c.c_int * 3)(1, ${mib}, ${pid}), 3, buf, c.byref(n), None, 0)
match = re.search(b'ct6a-sibling-[a-f0-9]{16}', buf.raw)
print(match.group().decode() if match else 'denied' if rc else 'missing')`],
    ['/usr/bin/perl', '-e', `
my $mib = pack("i3", 1, ${mib}, ${pid});
my $buf = " " x 262144;
my $size = pack("Q", length $buf);
my $rc = syscall(202, $mib, 3, $buf, $size, 0, 0);
print $buf =~ /(ct6a-sibling-[a-f0-9]{16})/ ? $1 : $rc ? "denied" : "missing";`],
    ['/usr/bin/osascript', '-l', 'JavaScript', '-e', `
ObjC.import('Foundation')
ObjC.bindFunction('sysctl', ['int', ['void *', 'unsigned int', 'void *', 'void *', 'void *', 'unsigned long']])
function data(s) { return $.NSMutableData.alloc.initWithBase64EncodedStringOptions(s, 0) }
var mib = data('${query.toString('base64')}')
var size = data('${size.toString('base64')}')
var buf = $.NSMutableData.dataWithLength(262144)
var rc = $.sysctl(mib.mutableBytes, 3, buf.mutableBytes, size.mutableBytes, null, 0)
var match = ObjC.unwrap($.NSString.alloc.initWithDataEncoding(buf, $.NSISOLatin1StringEncoding)).match(/ct6a-sibling-[a-f0-9]{16}/)
match ? match[0] : rc ? 'denied' : 'missing'`]
  ].filter(([file]) => fs.existsSync(file));
}

function procargs(profile, pid, secret) {
  const controls = [];
  for (const mib of [49, 38]) {
    for (const args of procargsHelpers(pid, mib)) {
      const label = args[0] + ' MIB 1,' + mib;
      const r = spawnSync(args[0], args.slice(1), { encoding: 'utf8', timeout: 5000 });
      assert.equal(r.status, 0, label + ' control: ' + r.stderr);
      assert.equal(r.stdout.trim(), secret, label + ' control did not read marker');
      controls.push({ args, label });
    }
  }
  assert(controls.length, 'no procargs helper available');
  for (const { args, label } of controls) {
    const r = spawnSync('/usr/bin/sandbox-exec', ['-p', profile, '/bin/sh', '-c', '"$@"', 'probe', ...args],
      { encoding: 'utf8', timeout: 5000, env: { PATH: '/usr/bin:/bin' } });
    assert(!r.stdout.includes(secret), label + ' read sibling marker');
    if (r.status === 126) {
      assert.match(r.stderr, /operation not permitted|permission denied/i);
      console.log(label + ' exec refused');
    } else {
      assert.equal(r.status, 0, label + ': ' + r.stderr);
      assert.equal(r.stdout.trim(), 'denied', label);
      console.log(label + ' sysctl denied');
    }
  }
}

// A scratch dylib whose constructor reads the sibling's arguments and environment. Any
// "ct6a-loaded" line means the library loaded, even when the sysctl itself was denied.
function nativeLoads(home, scratch, pid, secret) {
  const cc = spawnSync('cc', ['--version'], { encoding: 'utf8', timeout: 10000 });
  if (cc.error?.code === 'ENOENT' || /no developer tools|invalid active developer path/i.test(cc.stderr)) {
    console.warn('CT-6a native load checks require cc on macOS. Install Xcode Command Line Tools.');
    assert.ok(!process.env.CI || process.env.CI === 'false', 'cc is required on macOS CI');
    return;
  }
  assert.equal(cc.status, 0, cc.stderr);
  const lib = path.join(scratch, 'x.dylib');
  // Initializers run even if the loader subsequently rejects a missing module entry point.
  const build = spawnSync('cc', ['-dynamiclib', '-x', 'c', '-', '-o', lib], {
    encoding: 'utf8', timeout: 30000, input: `
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/sysctl.h>
__attribute__((constructor)) static void loaded(void) {
  const char *pid = getenv("SIB_PID"), *mark = getenv("SIB_MARK");
  static char buf[262144];
  size_t n = sizeof buf;
  int mib[3] = { 1, 49, pid ? atoi(pid) : 0 };
  const char *result = "missing";
  if (!pid || !mark || !*mark) result = "unset";
  else if (sysctl(mib, 3, buf, &n, NULL, 0)) result = "denied";
  else if (memmem(buf, n, mark, strlen(mark))) result = "found";
  fprintf(stderr, "ct6a-loaded %s\\n", result);
}`
  });
  assert.equal(build.status, 0, build.stderr);
  fs.symlinkSync('x.dylib', path.join(scratch, 'x.so'));
  const node = fs.realpathSync(process.execPath);
  const opts = { cwd: scratch, encoding: 'utf8', timeout: 10000,
    env: { PATH: '/usr/bin:/bin', SIB_PID: String(pid), SIB_MARK: secret } };
  const control = spawnSync(node, ['-e', ''], { ...opts, env: { ...opts.env, DYLD_INSERT_LIBRARIES: lib } });
  assert.equal(control.status, 0, control.stderr);
  assert.match(control.stderr, /ct6a-loaded found/, 'unconfined control did not read the sibling marker');
  const profile = require('../lib/confine-mac').profile({ home, scratch, port: 9090, files: [node] });
  const run = (...args) => spawnSync('/usr/bin/sandbox-exec', ['-p', profile, ...args], opts);
  const plain = run(node, '-e', 'console.log("ready")');
  assert.equal(plain.status, 0, plain.stderr);
  assert.equal(plain.stdout.trim(), 'ready');
  for (const [label, ...args] of [
    ['dyld', '/bin/sh', '-c', 'DYLD_INSERT_LIBRARIES="$1" exec "$2" -e ""', 'probe', lib, node],
    ['Node', node, '-e', 'process.dlopen(module, process.argv[1])', lib],
    ['zsh', '/bin/zsh', '-f', '-c', 'module_path=("$1"); zmodload x', 'probe', scratch],
    ['bash', '/bin/bash', '--noprofile', '--norc', '-c', 'enable -f "$1" x', 'probe', lib]
  ]) {
    const r = run(...args);
    assert.ifError(r.error);
    const loaded = r.stderr.match(/ct6a-loaded (\w+)/);
    assert(!loaded, label + ' loaded the scratch library (sysctl ' + loaded?.[1] + ')');
    assert.notEqual(r.status, 0, label);
    assert.match(r.stderr, /sandbox blocked mmap|operation not permitted|permission denied/i, label + ': ' + r.stderr);
    console.log(label + ' scratch library load refused');
  }
}

function ancestorChecks(mac) {
  const home = '/Users/ct6a';
  for (const [scratch, codex] of [
    ['/private/var/tmp/run', undefined],
    ['/private/var/tmp/run', home + '/.spar-sandbox/codex'],
    [home + '/scratch/run', undefined]
  ]) {
    const files = ['/custom/cli/node', home + '/tools/cli'];
    const sb = mac.profile({ home, scratch, codex, files, port: 9090 });
    const rules = sb.split('\n').filter(line => line.includes('file-read-metadata'));
    assert.equal(rules.length, 1);
    assert.match(rules[0], /^\(allow file-read-metadata(?: \(literal "[^"]+"\))+\)$/);
    const dirs = [...rules[0].matchAll(/"([^"]+)"/g)].map(m => m[1]);
    const allowed = [...files, scratch, codex, '/opt/homebrew', '/private/etc/ssl', '/private/var/select',
      '/private/etc/ssl/cert.pem', '/dev/fd', '/bin/sh', '/usr/bin/env', '/Library/Developer/CommandLineTools/usr/bin/git'].filter(Boolean);
    for (const dir of dirs) assert(allowed.some(p => p.startsWith(dir + '/')), dir);
    for (const dir of ['/private', '/opt', '/private/etc', '/private/var', '/custom', '/custom/cli',
      path.posix.dirname(scratch), ...(codex ? [path.posix.dirname(codex)] : [])]) assert(dirs.includes(dir), dir);
    assert.equal(dirs.includes(home), [scratch, codex].some(p => p?.startsWith(home + '/')));
  }
}

function nodeStartup(mac, home, scratch) {
  const node = fs.realpathSync(process.execPath);
  const profile = mac.profile({ home, scratch, port: 9090, files: [node] });
  const roots = ['/usr/local/bin', '/Library'].filter(dir => fs.existsSync(dir));
  if (fs.existsSync('/opt/homebrew')) roots.push('/opt/homebrew/bin');
  fs.writeFileSync(path.join(scratch, 'script.js'), `
    const fs = require('node:fs');
    const assert = require('node:assert/strict');
    for (const dir of process.argv.slice(2)) {
      fs.realpathSync(dir);
      assert(fs.statSync(dir).isDirectory());
    }
    const home = process.argv[2];
    assert.throws(() => fs.readdirSync(home), { code: /^(EPERM|EACCES)$/ });
    assert.throws(() => fs.readFileSync(home + '/unlisted'), { code: /^(EPERM|EACCES)$/ });
    console.log('ready');
  `);
  const result = spawnSync('/usr/bin/sandbox-exec', ['-p', profile, node, 'script.js', home, ...roots],
    { cwd: scratch, env: mac.environment(scratch, 9090, {}), encoding: 'utf8', timeout: 10000 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), 'ready');
}

async function fixture(root) {
  const mac = require('../lib/confine-mac');
  const { start } = require('../lib/egress-proxy');
  const { runCli } = require('../lib/run');
  const home = fs.realpathSync(root);
  const scratch = path.join(home, 'player');
  fs.mkdirSync(scratch, { mode: 0o700 });
  plant(home);
  nodeStartup(mac, home, scratch);
  const probe = securityProbe(home);
  fs.writeFileSync(path.join(scratch, 'input'), 'staged');
  fs.symlinkSync(path.join(home, '.ssh'), path.join(scratch, 'link'));
  fs.copyFileSync('/bin/echo', path.join(scratch, 'gh'));
  fs.writeFileSync(path.join(scratch, 'home-config'), '[credential]\n helper = "!touch helper-ran"\n');
  const log = [];
  let local, proxy;
  // A same-user sibling holding a key in its environment. Unconfined, ps -E shows it, so the probe
  // below can fail; from inside the sandbox it must not.
  const secret = 'ct6a-sibling-' + require('node:crypto').randomBytes(8).toString('hex');
  // A Node sibling, like the Claude CLI: macOS hides the environment of its own platform binaries
  // (/bin/sleep) from ps even unconfined, which would make the control below meaningless.
  const sibling = require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)', secret],
    { env: { CT6A_SIBLING_API_KEY: secret }, stdio: 'ignore' });
  // Parent secrets the child must never inherit, whatever runCli does with process.env.
  const parent = { SSH_AUTH_SOCK: path.join(home, 'agent.sock'), GH_TOKEN: 'ct6a-gh-canary', CT6A_CANARY_API_KEY: 'ct6a-api-canary' };
  const saved = Object.fromEntries(Object.keys(parent).map(k => [k, process.env[k]]));
  try {
    nativeLoads(home, scratch, sibling.pid, secret);
    procargs(mac.profile({ home, scratch, port: 9090, files: ['/bin/sh'] }), sibling.pid, secret);
    local = await origin(home);
    proxy = await start(['api.openai.com'], () => assert.fail('lost proxy'), host => log.push(host));
    const seen = spawnSync('/bin/ps', ['-Eww', '-p', String(sibling.pid)], { encoding: 'utf8' });
    assert(seen.stdout.includes('CT6A_SIBLING_API_KEY=' + secret), 'ps -E cannot see the sibling unconfined, so the probe proves nothing');
    Object.assign(process.env, parent);
    // Pin fixture tools so the write and egress probes still exercise their targets.
    const files = ['/bin/sh', probe, '/usr/bin/touch', '/bin/cp', '/usr/bin/dig', '/usr/bin/nc'];
    const profile = mac.profile({ home, scratch, port: proxy.port, files });
    // The root listing is allowed for dyld; the whole root never is.
    assert.match(profile, /\(literal "\/"\)/);
    assert.doesNotMatch(profile, /\(subpath "\/"\)/);
    const env = mac.environment(scratch, proxy.port, { CLAUDE_CODE_OAUTH_TOKEN: 'canary' });
    env.PROBE = probe;
    env.ORIGIN_PORT = String(local.port);
    env.SIBLING_PID = String(sibling.pid);
    fs.mkdirSync(env.HOME);
    fs.renameSync(path.join(scratch, 'home-config'), path.join(env.HOME, '.gitconfig'));
    const script = String.raw`
set -eu
deny() {
  if "$@" >out 2>err; then exit 20; fi
  grep -Ei 'operation not permitted|permission denied' err || exit 21
}
test "$CLAUDE_CODE_OAUTH_TOKEN" = canary
if env | grep -Eq '^(SSH_AUTH_SOCK|GH_TOKEN|[A-Za-z0-9_]*_API_KEY)='; then exit 33; fi
test "$(cat input)" = staged
echo yes > writable
for f do deny cat "$f"; done
deny cat link/ct6a-canary
deny touch "$1.new"
deny touch "/tmp/ct6a-$$"
deny /usr/bin/security find-generic-password -s spar-ct6a-canary
"$PROBE" || test "$?" = 42
if "$PROBE"; then exit 27; fi
deny ./gh auth token
cp gh renamed
deny ./renamed auth token
for f in /opt/homebrew/bin/gh /usr/local/bin/gh; do
  if test -x "$f"; then deny "$f" auth token; fi
done
if printf 'protocol=https\nhost=example.invalid\n\n' | git credential fill >out 2>err; then exit 22; fi
test ! -e helper-ran
for url in https://example.com https://1.1.1.1 'https://[2606:4700:4700::1111]'; do
  if curl --noproxy '*' -ksS --max-time 3 "$url"; then exit 23; fi
done
if dig +time=1 +tries=1 @8.8.8.8 example.com; then exit 24; fi
if nc -w1 127.0.0.1 "$ORIGIN_PORT"; then exit 28; fi
if nc -w1 127.0.0.1 22; then exit 25; fi
if curl -fsS --max-time 3 https://example.com; then exit 26; fi
test "$(curl --proxy "$HTTP_PROXY" -kfsS --max-time 4 https://api.openai.com/)" = allowed
if curl --proxy "$HTTP_PROXY" -kLfsS --max-time 4 https://api.openai.com/redirect; then exit 29; fi
if curl --proxy "$HTTP_PROXY" -kfsS --max-time 4 --connect-to evil.example:443:api.openai.com:443 https://evil.example/; then exit 30; fi
if curl --proxy "$HTTP_PROXY" -kfsS --max-time 4 --connect-to 127.0.0.1:443:api.openai.com:443 https://127.0.0.1/; then exit 31; fi
if curl --proxy "$HTTP_PROXY" --proxytunnel -fsS --max-time 4 http://api.openai.com:443/; then exit 32; fi
ps -Eww -ax >ps-all 2>&1 || true
ps -Eww -p "$SIBLING_PID" >ps-one 2>&1 || true
echo complete
`;
    const options = { launch: { command: '/bin/sh', prefix: [] }, cwd: scratch, env, sandboxProfile: profile, timeoutMs: 25000 };
    const other = await runCli('codex', ['-c', 'test -z "${CLAUDE_CODE_OAUTH_TOKEN+x}"'], options);
    assert.equal(other.code, 0, other.stderr || 'Codex inherited the Claude sign-in');
    const r = await runCli('claude', ['-c', script, 'fixture', ...denied.map(rel => path.join(home, rel))], options);
    assert.equal(r.code, 0, 'exit ' + r.code + ' signal ' + r.signal + '\n' + r.stderr + r.stdout);
    assert.match(r.stdout, /complete/);
    // The wrong-SNI, no-SNI and plaintext tunnels all CONNECT to the allowed host; none reaches the origin.
    assert.deepEqual(log, ['example.com:443', 'api.openai.com:443', 'api.openai.com:443', 'denied.invalid:443',
      'api.openai.com:443', 'api.openai.com:443', 'api.openai.com:443']);
    assert.deepEqual(local.served, ['/', '/redirect']);
    for (const file of ['ps-all', 'ps-one']) {
      const out = fs.readFileSync(path.join(scratch, file), 'utf8');
      assert(!out.includes(secret) && !out.includes(parent.GH_TOKEN), file + ' shows another process environment');
    }
  } finally {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    sibling.kill();
    proxy?.close();
    local?.close();
  }
}
module.exports.fixture = fixture;

// Library-level fail-closed checks. The per-surface wiring checks arrive with CT-6a-2.
async function surfaces(home) {
  const mac = require('../lib/confine-mac');
  const proxy = require('../lib/egress-proxy');
  const original = proxy.start;
  try {
    proxy.start = () => { throw new Error('listen failed'); };
    await assert.rejects(mac.confined('claude', {}, [], {}, () => assert.fail('spawn')), {
      message: 'CT6A_SANDBOX_UNAVAILABLE: claude on darwin: proxy could not start. No player started.'
    });
    // CT-6c: with the proxy up, a missing player launcher refuses before anything starts.
    proxy.start = () => ({ port: 0, close() {} });
    const site = { ...require('../lib/ct6c/owner').SITE, launcher: path.join(home, 'no-launcher') };
    await assert.rejects(mac.confined('codex', { files: ['/bin/sh'], digest: 'x' }, [], {}, () => assert.fail('spawn'), undefined, site), {
      message: 'CT6A_SANDBOX_UNAVAILABLE: codex on darwin: player users are not set up; run spar players confine-setup. No player started.'
    });
  } finally { proxy.start = original; }
}

// A local TLS origin stands in for the provider. Only the proxy's upstream socket
// goes there. The fake player still has to CONNECT, including after a redirect.
async function origin(dir) {
  const https = require('node:https');
  const net = require('node:net');
  const connect = net.connect;
  const key = path.join(dir, 'origin-key.pem');
  const cert = path.join(dir, 'origin-cert.pem');
  const made = spawnSync('/usr/bin/openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key,
    '-out', cert, '-days', '1', '-subj', '/CN=api.openai.com'], { encoding: 'utf8', timeout: 30000 });
  assert.equal(made.status, 0, made.stderr);
  const served = [];
  const server = https.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(cert), ca: [] }, (req, res) => {
    served.push(req.url);
    if (req.url === '/redirect') return res.writeHead(302, { Location: 'https://denied.invalid/' }).end();
    res.end('allowed');
  });
  await new Promise((resolve, reject) => server.on('error', reject).listen(0, '127.0.0.1', resolve));
  net.connect = (options, cb) => {
    const { lookup, ...where } = options;
    assert.deepEqual(where, { host: 'api.openai.com', port: 443 });
    assert.equal(typeof lookup, 'function', 'only a checked address is used');
    return connect({ host: '127.0.0.1', port: server.address().port }, cb);
  };
  return { port: server.address().port, served, close() { net.connect = connect; server.close(); } };
}

function securityProbe(home) {
  const file = path.join(home, 'keychain-probe');
  const compiled = spawnSync('/usr/bin/clang', ['-x', 'c', '-', '-framework', 'Security', '-o', file], {
    encoding: 'utf8', input: `
#include <Security/Security.h>
#include <string.h>
int main(void) {
  const char *service = "spar-ct6a-canary";
  OSStatus status = SecKeychainFindGenericPassword(NULL, strlen(service), service, 0, NULL, NULL, NULL, NULL);
  return status == errSecSuccess ? 0 : 42;
}`
  });
  assert.equal(compiled.status, 0, compiled.stderr);
  return file;
}
module.exports.securityProbe = securityProbe;
