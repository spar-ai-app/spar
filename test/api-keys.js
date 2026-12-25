'use strict';

process.env.SPAR_TEST_DISABLE_API_KEYCHAIN = '1';

const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const child = require('child_process');
const { setImmediate: waitForDispatch } = require('timers/promises');
const { SYSTEM } = require('../lib/openrouter');

const provider = 'anthropic';
const model = 'claude-haiku-5-5';
// The same API model twice is refused, so the other side plays a second model on the same key.
const secondModel = 'claude-sonnet-5-5';
const prefix = 'fixture-credential';
const priorKey = prefix + '-previous';
const studioKey = prefix + '-studio-"\\';
const labKey = prefix + '-lab';
const freshExpiry = () => new Date(Date.now() + 2 * 3600000).toISOString();
const credentials = { ANTHROPIC_API_KEY: priorKey, OPENROUTER_API_KEY: labKey, SPAR_TEST_API_KEY: studioKey };
const outputIsSafe = output => !output.includes(prefix);

function response(key, tokens, { stop = 'end_turn', interrupted = false } = {}) {
  const events = [
    { type: 'message_start', message: { usage: { input_tokens: tokens } } },
    { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Fixture ' + key } },
    { type: 'message_delta', delta: { stop_reason: stop }, usage: { output_tokens: tokens } },
    { type: 'message_stop' },
  ];
  if (interrupted) events.splice(2);
  return new Response(events.map(event => 'data: ' + JSON.stringify(event) + '\n').join(''));
}

const windowsHost = process.platform === 'win32';

function windowsAclGrant(file, operation, grant) {
  const exe = path.join(process.env.SystemRoot, 'System32', 'icacls.exe');
  const result = child.spawnSync(exe, [file, operation, grant], { encoding: 'utf8', windowsHide: true,
    env: { SystemRoot: process.env.SystemRoot } });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
}

async function main(home, ok) {
  assert(home && process.env.HOME === home && process.env.USERPROFILE === home && os.homedir() === home,
    'The API key fixture requires an isolated home');
  const fixtureExpiry = freshExpiry();
  const originalSpawn = child.spawnSync;
  const originalFetch = global.fetch;
  const installed = new Map([['spar-anthropic-api', priorKey]]);
  const lines = [];
  const requests = [];
  try {
    Object.assign(process.env, credentials);
    child.spawnSync = (file, args, options) => {
      if (windowsHost && ['whoami.exe', 'icacls.exe'].includes(path.win32.basename(file))) {
        return originalSpawn(file, args, options);
      }
      assert.equal(file, '/usr/bin/security');
      assert(outputIsSafe(JSON.stringify(args)));
      assert.deepEqual(options.env, {});
      assert.equal(options.shell, false);
      if (args[0] === '-i') {
        assert.deepEqual(args, ['-i']);
        const [, service, value] = /^add-generic-password -s (spar-api\/(?:anthropic|local)\/[0-9a-f-]+) -a spar -w ([A-Za-z0-9+/=]+)\n$/.exec(options.input);
        installed.set(service, value);
        return { status: 0, stdout: studioKey, stderr: studioKey };
      }
      const service = args[2];
      if (service !== 'spar-anthropic-api') assert.deepEqual(args.slice(3, 5), ['-a', 'spar']);
      if (args[0] === 'delete-generic-password') return { status: installed.delete(service) ? 0 : 44 };
      assert.equal(args[0], 'find-generic-password');
      return { status: installed.has(service) ? 0 : 44,
        stdout: args.at(-1) === '-w' ? installed.get(service) + '\n' : '', stderr: studioKey };
    };
    // The in-process Keychain double above owns every security call in this fixture.
    delete process.env.SPAR_TEST_DISABLE_API_KEYCHAIN;
    // Only the Keychain selectors see Darwin. The host handles paths, ACLs and file publication.
    const asDarwin = fn => (...args) => {
      const platform = process.platform;
      Object.defineProperty(process, 'platform', { value: 'darwin' });
      try { return fn(...args); }
      finally { Object.defineProperty(process, 'platform', { value: platform }); }
    };
    const secrets = require('../lib/api-key-store');
    const budget = require('../lib/anthropic-budget');
    for (const method of ['legacyExists', 'legacyPresent', 'newRef']) secrets[method] = asDarwin(secrets[method]);
    const store = secrets.store;
    secrets.store = (provider, record, dir) => record.secretRef === secrets.legacyRef
      ? asDarwin(store)(provider, record, dir)
      : store(provider, record, dir);
    if (windowsHost) {
      require('./fakes/windows-dpapi');
      const legacyPaths = budget.legacyPaths;
      budget.legacyPaths = () => ({ ...legacyPaths(), windows: true });
      secrets.directory(budget.legacyPaths().dir, true);
    }
    const { player: terminalPlayer, runPlayers, privateWindowsAcl } = require('../lib/players');
    const { hasKey, makePlayer, reservationFor } = require('../lib/anthropic');
    const keys = require('../lib/api-keys');
    const run = (...args) => runPlayers(args, line => lines.push(line));
    const launch = (alias, prompt = 'Fixture prompt') => makePlayer(model, { cli: true, alias }).play({ prompt });
    const select = alias => keys.resolve(provider, alias);
    const ledger = alias => keys.ledger(provider, select(alias));
    const state = paths => JSON.parse(fs.readFileSync(paths.file, 'utf8'));
    const add = async (alias, secret) => {
      const source = path.join(home, 'input');
      fs.writeFileSync(source, secret + '\n', { mode: 0o600 });
      try { await run('keys', 'add', provider, alias, '--from-file', source); }
      finally { fs.unlinkSync(source); }
    };
    global.fetch = async (url, options) => {
      assert.equal(url, 'https://api.anthropic.com/v1/messages');
      assert.equal(options.redirect, 'error');
      const key = options.headers['x-api-key'];
      return new Promise(resolve => requests.push({ key, resolve, body: JSON.parse(options.body) }));
    };
    assert.deepEqual(keys.parseSelector('anthropic:family/model:version@studio'), {
      provider, model: 'family/model:version', alias: 'studio',
    });
    assert.equal(keys.parseSelector('anthropic:model@Studio'), null);
    const connector = require('../lib/hub/run-players');
    const connectorId = provider + ':' + model;
    const legacy = budget.legacyPaths();
    assert.equal(hasKey(), true);
    assert.equal(fs.existsSync(path.join(home, '.spar', 'api-keys')), false);
    budget.configure(['--cap', '1', '--until', fixtureExpiry], line => lines.push(line), legacy);
    const oldOutput = lines.pop();
    const legacyTurn = connector.budgetPlayer(connectorId).agent.play({ prompt: 'Legacy connector' });
    await waitForDispatch();
    assert.ok(requests[0].key === priorKey);
    requests.shift().resolve(response(priorKey, 0));
    await legacyTurn;
    assert.equal(state(legacy).calls, 1);
    await run('budget', 'anthropic');
    assert.equal(lines.pop(), oldOutput);
    assert.deepEqual(keys.inventory(provider), [{ alias: 'default', default: true, auto: true, left_usd: 1, until: fixtureExpiry }]);
    assert.equal(ledger('default').file, legacy.file);
    assert.equal(ledger('default').lock, legacy.lock);
    assert.equal(ledger('default').log, legacy.log);
    const oldTurn = launch();
    await waitForDispatch();
    assert.equal(requests[0].key, priorKey);
    requests.shift().resolve(response(priorKey, 10));
    await oldTurn;
    assert.equal(state(legacy).spent_usd, 0.000006);
    ok('Claude API migration preserves the legacy budget output, secret reference, ledger and charge');

    await add('studio', studioKey);
    assert.equal(select().id, select('default').id);
    assert.equal(select().auto, true);
    assert.equal(select('studio').auto, false);
    await add('lab', labKey);
    await assert.rejects(add('studio', labKey), /alias already exists/);
    await assert.rejects(add('spare', studioKey), /already registered/);
    await assert.rejects(launch('missing'), /spar players keys list/);
    await assert.rejects(launch('studio'), /no budget.*budget anthropic@studio/);
    assert.equal(requests.length, 0);
    await assert.rejects(run('budget', 'anthropic@studio', '--amount', '2', '--expires', '2099-02-30'), /budget anthropic@studio/);
    await run('budget', 'anthropic@studio', '--amount', '2', '--expires', '2099-01-01');
    assert.equal(keys.inventory(provider).find(key => key.alias === 'studio').until, '2099-01-01T00:00:00.000Z');
    await run('budget', 'anthropic@studio', '--amount', '2', '--expires', fixtureExpiry);
    await run('budget', 'anthropic@lab', '--amount', '3', '--expires', fixtureExpiry);
    const studio = ledger('studio');
    const lab = ledger('lab');
    const expired = { ...state(lab), until: '2000-01-01T00:00:00.000Z' };
    fs.writeFileSync(lab.file, JSON.stringify(expired));
    assert.equal(keys.inventory(provider).find(key => key.alias === 'lab').left_usd, 0);
    await assert.rejects(launch('lab'), /expired.*budget anthropic@lab/);
    assert.equal(requests.length, 0);
    await run('budget', 'anthropic@lab', '--amount', '3', '--expires', new Date(Date.now() + 89 * 60000).toISOString());
    await assert.rejects(launch('lab'), /less than 5400 seconds.*budget anthropic@lab/);
    assert.equal(requests.length, 0);
    await run('budget', 'anthropic@lab', '--amount', '3', '--expires', fixtureExpiry);
    ok('Claude API rejects duplicate aliases and secrets, unknown aliases and missing or expired budgets');

    for (const [id, paths] of [[connectorId, legacy], [connectorId + '@studio', studio]]) {
      for (const agent of [terminalPlayer(id), connector.budgetPlayer(id).agent]) {
        const before = state(paths);
        const originalNow = Date.now;
        try {
          await assert.rejects(agent.play({
            prompt: 'Fixture deadline',
            onStep: () => {
              assert.equal(state(paths).calls, before.calls + 1);
              Date.now = () => Date.parse(fixtureExpiry);
            },
          }), error => {
            assert.doesNotMatch(error.message, /undefined/);
            assert.equal(error.message, paths.label + ' budget has expired.');
            assert.equal(error.budgetUnavailable, true);
            return true;
          });
        } finally { Date.now = originalNow; }
        assert.deepEqual(state(paths), before);
        assert.equal(requests.length, 0);
      }
    }
    ok('terminal and chat connector turns name the legacy or managed ledger when the budget expires after reservation');

    await run('keys', 'default', provider, 'studio');
    await assert.rejects(launch(), /auto-pick off/);
    assert.match(connector.budgetListing(connectorId).reason, /auto-pick off/);
    await run('keys', 'auto', provider, 'studio', 'on');
    assert.equal(connector.budgetListing(connectorId).budget_left_usd, 2);
    assert.equal(connector.budgetListing(connectorId).key_alias, 'studio');
    const studioService = 'spar-api/anthropic/' + studio.keyId;
    const storedStudio = installed.get(studioService);
    installed.delete(studioService);
    assert.equal(hasKey(), false);
    assert.match(connector.budgetListing(connectorId).reason, /key unavailable/);
    installed.set(studioService, storedStudio);
    assert.equal(hasKey(), true);
    assert.equal(connector.budgetListing(connectorId + '@lab').budget_left_usd, 3);
    assert.match(connector.budgetPlayer(connectorId + '@missing').reason, /spar players keys list/);
    const player = makePlayer(model, { cli: true });
    const pendingStudio = player.play({ prompt: 'Studio turn' });
    const pendingLab = launch('lab', 'Lab turn');
    await waitForDispatch();
    assert.deepEqual(requests.map(request => request.key), [studioKey, labKey]);
    assert(state(studio).spent_usd > 0);
    assert(state(lab).spent_usd > 0);
    await run('keys', 'rename', provider, 'studio', 'workshop');
    await run('keys', 'auto', provider, 'workshop', 'on');
    assert.equal(keys.inventory(provider).find(key => key.alias === 'workshop').auto, true);
    await run('keys', 'default', provider, 'lab');
    const held = state(studio).spent_usd;
    await run('budget', 'anthropic@workshop', '--amount', '4', '--expires', fixtureExpiry);
    assert.equal(state(studio).spent_usd, held);
    const stdinTty = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
    Object.defineProperty(process.stdin, 'isTTY', { value: false, configurable: true });
    try { await assert.rejects(run('keys', 'remove', provider, 'workshop'), /terminal to confirm/); }
    finally {
      if (stdinTty) Object.defineProperty(process.stdin, 'isTTY', stdinTty);
      else delete process.stdin.isTTY;
    }
    assert.equal(select('workshop').id, studio.keyId);
    keys.edit('remove', provider, 'workshop', undefined, studio.keyId);
    assert(!installed.has('spar-api/anthropic/' + studio.keyId));
    requests[1].resolve(response(labKey, 100));
    requests[0].resolve(response(studioKey, 20));
    const replies = await Promise.all([pendingStudio, pendingLab]);
    assert.deepEqual(replies.map(reply => reply.text), ['Fixture [redacted]', 'Fixture [redacted]']);
    assert.equal(state(studio).spent_usd, 0.000012);
    assert.equal(state(lab).spent_usd, 0.00006);
    await assert.rejects(player.play({ prompt: 'No key switch' }), /was removed.*keys list/);
    const failed = launch('lab');
    await waitForDispatch();
    requests.at(-1).resolve(new Response(labKey, { status: 401 }));
    await assert.rejects(failed, error => /HTTP 401/.test(error.message) && outputIsSafe(error.stack));
    assert.equal(state(lab).spent_usd, 0.00006);
    await run('keys', 'default', provider, 'default');
    const legacyBefore = state(legacy);
    const labBefore = state(lab);
    const assertHeld = (request, settled) => {
      assert.equal(request.key, labKey);
      assert.equal(request.body.max_tokens, 128000);
      const input = Buffer.byteLength(SYSTEM) + request.body.messages.reduce(
        (sum, message) => sum + Buffer.byteLength(message.content) + 16, 64);
      const reserved = reservationFor(model, input, false);
      assert.equal(Math.round(state(lab).spent_usd * budget.scale),
        Math.round(labBefore.spent_usd * budget.scale) + settled + reserved);
      assert.deepEqual(state(legacy), legacyBefore);
    };
    const continued = launch('lab');
    await waitForDispatch();
    const opening = requests.at(-1);
    assertHeld(opening, 0);
    opening.resolve(response(labKey, 10, { stop: 'max_tokens' }));
    await waitForDispatch();
    const continuation = requests.at(-1);
    assert.notEqual(continuation, opening);
    assertHeld(continuation, 6000);
    assert.equal(continuation.body.messages[1].content, 'Fixture [redacted]');
    continuation.resolve(response(labKey, 20));
    const joined = await continued;
    assert.equal(joined.text, 'Fixture [redacted]Fixture [redacted]');
    assert.equal(joined.cost, 0.000018);

    const interrupted = launch('lab');
    await waitForDispatch();
    const cut = requests.at(-1);
    assertHeld(cut, 18000);
    cut.resolve(response(labKey, 100, { interrupted: true }));
    const partial = await interrupted;
    // Without final usage an interrupted request keeps its full reservation on this key's ledger.
    const estimatedCost = reservationFor(model, Buffer.byteLength(SYSTEM) + cut.body.messages.reduce(
      (sum, message) => sum + Buffer.byteLength(message.content) + 16, 64), false) / budget.scale;
    assert.equal(partial.text, 'Fixture [redacted]');
    assert.match(partial.warnings[0], /could not finish/);
    assert.equal(partial.cost, estimatedCost);
    assert.equal(state(lab).calls, labBefore.calls + 3);
    assert.equal(state(lab).spent_usd, labBefore.spent_usd + 0.000018 + estimatedCost);
    assert.deepEqual(state(legacy), legacyBefore);
    assert.equal(state(studio).spent_usd, 0.000012);
    await run('keys', 'default', provider, 'lab');
    ok('A non-default key reserves the full output per continuation and settles an interrupted stream from its own usage');
    for (const paths of [studio, lab, legacy]) assert(outputIsSafe(fs.readFileSync(paths.log, 'utf8')));
    const registry = path.join(home, '.spar', 'api-keys', 'registry.json');
    assert(outputIsSafe(fs.readFileSync(registry, 'utf8')));
    if (windowsHost) {
      privateWindowsAcl(registry);
      privateWindowsAcl(path.dirname(registry));
    } else {
      assert.equal(fs.statSync(registry).mode & 0o777, 0o600);
      assert.equal(fs.statSync(path.dirname(registry)).mode & 0o777, 0o700);
    }
    assert(lines.every(outputIsSafe));
    keys.edit('remove', provider, 'lab', undefined, lab.keyId);
    await assert.rejects(launch(), /No default.*spar players keys default/);
    keys.edit('remove', provider, 'default', undefined, select('default').id);
    installed.set('spar-anthropic-api', priorKey);
    assert.deepEqual(keys.inventory(provider), []);
    assert.equal(hasKey(), false);
    ok('parallel reservations settle on their original ledgers through rename, default change, budget edit and removal');
    ok('Keychain stdin keeps secrets out of argv and env, and provider text, errors, registry and spend logs stay sanitized');

    keys.add('local', 'orchard', studioKey, { url: 'http://127.0.0.1:8080', model: 'orchard',
      displayName: 'Orchard', contextTokens: 262144 });
    const local = keys.resolve('local', 'orchard');
    assert(installed.has('spar-api/local/' + local.id));
    assert.equal(keys.read('local', local.id), studioKey);
    assert(outputIsSafe(fs.readFileSync(registry, 'utf8')));
    keys.edit('remove', 'local', 'orchard', undefined, local.id);
    assert(!installed.has('spar-api/local/' + local.id));
    // A local player named grok before spar took that name can be removed and added again. A new xai cannot.
    const lamp = { url: 'http://127.0.0.1:8080', model: 'lamp', displayName: 'Lamp', contextTokens: 8192 };
    assert.throws(() => keys.add('local', 'grok', studioKey, lamp), /not a built-in player name/);
    keys.add('local', 'lamp', studioKey, lamp);
    const before = JSON.parse(fs.readFileSync(registry, 'utf8'));
    before.local.keys.find(key => key.alias === 'lamp').alias = 'grok';
    fs.writeFileSync(registry, JSON.stringify(before));
    keys.edit('remove', 'local', 'grok', undefined, keys.resolve('local', 'grok').id);
    keys.add('local', 'grok', studioKey, lamp);
    assert.throws(() => keys.add('local', 'xai', labKey, lamp), /not a built-in player name/);
    keys.edit('remove', 'local', 'grok', undefined, keys.resolve('local', 'grok').id);
    ok('local Keychain entries round-trip and delete without credentials in arguments');

    const disk = path.join(home, 'disk');
    const parent = path.join(disk, provider);
    const dir = path.join(parent, 'fixture');
    for (const folder of [disk, parent, dir]) secrets.directory(folder, true);
    const fileStore = store(provider, { id: 'fixture', secretRef: windowsHost ? 'dpapi' : 'file' }, dir);
    const file = path.join(dir, 'secret');
    fileStore.write(labKey);
    assert(fileStore.read() === labKey);
    if (windowsHost) {
      const everyone = '*S-1-1-0';
      for (const entry of [file, dir]) {
        assert.equal(fileStore.read(), labKey);
        const before = fs.statSync(entry, { bigint: true });
        windowsAclGrant(entry, '/grant', everyone + ':(R)');
        try {
          assert.notEqual(fs.statSync(entry, { bigint: true }).ctimeNs, before.ctimeNs);
          assert.throws(() => fileStore.read(), { code: 'SPAR_PRIVATE_ACL' });
        } finally { windowsAclGrant(entry, '/remove:g', everyone); }
      }
    } else {
      fs.chmodSync(file, 0o644);
      assert.throws(() => fileStore.read(), /mode 0600/);
      fs.chmodSync(file, 0o600);
      fs.chmodSync(dir, 0o755);
      assert.throws(() => fileStore.read(), /private directories/);
      fs.chmodSync(dir, 0o700);
    }
    assert(fileStore.read() === labKey);
    fileStore.remove();
    assert(!fs.existsSync(file));
    const target = path.join(home, 'stand-in');
    if (windowsHost) {
      // A junction exercises the same lstat rejection without requiring symlink privileges.
      fs.mkdirSync(target);
      fs.symlinkSync(target, file, 'junction');
      assert.throws(() => fileStore.read(), /private regular file/);
    } else {
      fs.writeFileSync(target, studioKey, { mode: 0o600 });
      fs.symlinkSync(target, file, 'file');
      assert.throws(() => fileStore.read(), { code: 'ELOOP' });
    }
    fs.rmSync(file, { recursive: true, force: true, maxRetries: 5 });
    fs.renameSync(dir, dir + '-old');
    fs.symlinkSync(dir + '-old', dir, 'junction');
    assert.throws(() => fileStore.read(), /private directories/);
    ok('Claude API disk storage refuses loose permissions and file and directory symlinks');
  } finally {
    process.env.SPAR_TEST_DISABLE_API_KEYCHAIN = '1';
    child.spawnSync = originalSpawn;
    global.fetch = originalFetch;
  }
}

module.exports = ok => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-api-keys-'));
  try {
    const result = child.spawnSync(process.execPath, [__filename, home], {
      env: { ...process.env, HOME: home, USERPROFILE: home, SPAR_HUB_DIR: path.join(home, 'hub') },
      encoding: 'utf8', timeout: 120000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, safeOutput(result.stderr));
    assert(outputIsSafe(result.stdout + result.stderr));
    assert(result.stdout.trim(), 'The API key fixture must report completed checks');
    for (const line of result.stdout.trim().split(/\r?\n/)) ok(line);
  } finally { fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 }); }
};

function safeOutput(output) {
  return outputIsSafe(output) ? output : 'API key fixture failed with credential-bearing output.';
}

if (require.main === module) {
  const checks = [];
  main(process.argv[2], line => checks.push(line)).then(
    () => console.log(checks.join('\n')),
    error => { console.error(safeOutput(error.stack)); process.exitCode = 1; },
  );
}

// Run in a fresh process so the Windows helpers capture the fake spawn function.
function windowsStorage() {
  const assert = require('assert/strict');
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-api-keys-win-'));
  process.env.HOME = process.env.USERPROFILE = root;
  const account = 'FIXTURE\\' + os.userInfo().username;
  const calls = [];
  let unsafe = false, fault, whoFault, ownerFault;
  Object.defineProperty(process, 'platform', { value: 'win32' });
  process.env.SystemRoot = 'C:\\Windows';
  require('child_process').spawnSync = (file, args, options) => {
    const exe = path.win32.basename(file);
    calls.push({ exe, args, env: options.env });
    let stdout = '';
    if (exe === 'whoami.exe') {
      if (whoFault) return whoFault;
      stdout = account + '\r\n';
    }
    if (ownerFault && options.env.SPAR_ACL_ENTRY) return ownerFault();
    if (exe === 'icacls.exe' && args.length === 1) {
      if (fault) return fault;
      stdout = args[0] + ' ' + account + ':(F)\r\n' + (unsafe ? ' Everyone:(F)\r\n' : '') + '\r\nSuccessfully processed 1 files; Failed processing 0 files\r\n';
    }
    if (exe === 'powershell.exe') stdout = args.at(-1).includes('SecureStringToBSTR') ? '66697874757265' : 'encrypted';
    return { status: 0, stdout, stderr: '' };
  };
  try {
    const { directory, store } = require('./lib/api-key-store');
    const parent = path.join(root, 'anthropic');
    const dir = path.join(parent, 'fixture');
    directory(parent, true);
    directory(dir, true);
    const secret = store('anthropic', { id: 'fixture', secretRef: 'dpapi' }, dir);
    const file = path.join(dir, 'secret');
    const fileChecks = () => calls.filter(({ exe, args }) => exe === 'icacls.exe' && args[0] === file).length;
    secret.write('fixture');
    assert.equal(fileChecks(), 1, 'verify the new secret before returning from write');
    assert.equal(secret.read(), 'fixture');
    assert.equal(fileChecks(), 1, 'the immediate read reuses that check');
    const localDir = path.join(root, 'local', 'fixture');
    directory(path.dirname(localDir), true);
    directory(localDir, true);
    const localStore = store('local', { id: 'fixture', secretRef: 'dpapi' }, localDir);
    localStore.write('fixture');
    assert.equal(localStore.read(), 'fixture');
    assert.equal(fs.readFileSync(path.join(localDir, 'secret'), 'utf8'), 'encrypted');
    assert(calls.some(({ args }) => args[0] === path.join(localDir, 'secret')));
    const { privateWindowsAcl, clearWindowsAclCacheForTest } = require('./lib/players');
    const count = exe => calls.filter(call => call.exe === exe).length;
    assert.equal(count('whoami.exe'), 1);

    const checked = path.join(root, 'checked');
    fs.mkdirSync(checked);
    let now = process.hrtime.bigint();
    process.hrtime.bigint = () => now;
    const expectChecks = (extra, check) => {
      const before = count('icacls.exe');
      check();
      assert.equal(count('icacls.exe') - before, extra);
    };
    const statSync = fs.statSync;
    fs.statSync = (file, options) => statSync(file === path.join(root, 'CHECKED') ? checked : file, options);
    expectChecks(1, () => {
      privateWindowsAcl(checked);
      privateWindowsAcl(checked);
      privateWindowsAcl(path.join(checked, '..', 'CHECKED'));
    });
    fs.statSync = statSync;
    now += 5_000_000_001n;
    expectChecks(1, () => privateWindowsAcl(checked));
    const before = fs.statSync(checked, { bigint: true });
    // NTFS does not move the change time for utimes, but adding and removing an entry does (a real ACL
    // change also moves it; see the icacls grant check above).
    for (let tries = 0; tries < 50 && fs.statSync(checked, { bigint: true }).ctimeNs === before.ctimeNs; tries++) {
      fs.rmdirSync(fs.mkdtempSync(path.join(checked, 'touch-')));
    }
    const changed = fs.statSync(checked, { bigint: true });
    assert.equal(changed.ino, before.ino);
    assert.notEqual(changed.ctimeNs, before.ctimeNs);
    expectChecks(1, () => privateWindowsAcl(checked));
    fs.renameSync(checked, checked + '-old');
    expectChecks(1, () => privateWindowsAcl(checked + '-old'));
    fs.mkdirSync(checked);
    assert.notEqual(fs.statSync(checked, { bigint: true }).ino, changed.ino);
    expectChecks(1, () => privateWindowsAcl(checked));
    expectChecks(2, () => privateWindowsAcl(checked, true));
    clearWindowsAclCacheForTest();
    unsafe = true;
    expectChecks(2, () => {
      for (let attempt = 0; attempt < 2; attempt++) {
        assert.throws(() => privateWindowsAcl(checked), {
          code: 'SPAR_PRIVATE_ACL',
          message: `Cannot verify a private Windows ACL for ${checked}. Only the current user, SYSTEM and Administrators may have access.`,
        });
      }
    });
    unsafe = false;
    // The lock trace drops a reason it does not know, so each one must pass its filter too.
    const traced = error => require('./scripts/lock-trace').aclReason(error);
    const refused = (aclReason, check = () => privateWindowsAcl(checked)) => {
      clearWindowsAclCacheForTest();
      assert.throws(check, error => {
        assert.equal(error.code, 'SPAR_PRIVATE_ACL');
        assert.equal(error.aclReason, aclReason);
        assert.equal(error.message,
          `Cannot verify a private Windows ACL for ${checked}. Only the current user, SYSTEM and Administrators may have access.`);
        assert.equal(traced(error), aclReason);
        return true;
      });
    };
    const listed = grants => ({ status: 0, stderr: '',
      stdout: `${checked} ${grants}\r\n\r\nSuccessfully processed 1 files; Failed processing 0 files\r\n` });
    for (const [result, reason] of [
      [{ status: null, error: { code: 'EAGAIN' } }, 'icacls.exe error EAGAIN'],
      [{ status: null, error: { code: 'PRIVATE_MARKER' } }, 'icacls.exe error other'],
      [{ status: 5, stdout: '', stderr: '' }, 'icacls.exe exit 5'],
      [{ status: null, signal: 'SIGTERM' }, 'icacls.exe exit SIGTERM'],
      [{ status: 0, stdout: '', stderr: 'secret C:\\x' }, 'icacls.exe stderr'],
      [{ status: 0, stdout: 'broken', stderr: '' }, 'icacls.exe output'],
      [listed('NT AUTHORITY\\SYSTEM:(F)'), 'current user has no access'],
    ]) {
      fault = result;
      refused(reason);
    }
    fault = undefined;
    unsafe = true;
    refused('other account has access');
    unsafe = false;
    const mkdirSync = fs.mkdirSync;
    fs.mkdirSync = () => { throw Object.assign(new Error('no'), { code: 'EPERM' }); };
    try {
      assert.throws(() => require('./lib/players').privateWindowsStorage(path.join(root, 'storage')),
        error => error.code === 'SPAR_PRIVATE_ACL' && error.aclReason === 'storage EPERM' && traced(error) === 'storage EPERM');
    } finally { fs.mkdirSync = mkdirSync; }
    assert.equal(count('whoami.exe'), 1);
    assert(calls.some(({ exe, args }) => exe === 'icacls.exe' && args[0] === dir && args.includes('/grant:r')));
    assert(calls.some(({ exe, args }) => exe === 'icacls.exe' && args[0] === path.join(dir, 'secret')));
    assert.equal(calls.filter(({ exe }) => exe === 'powershell.exe').length, 4);
    for (const { exe, env } of calls) {
      assert(env, exe + ' must receive an explicit environment');
      assert.equal(env.SystemRoot, process.env.SystemRoot);
      assert.deepEqual(Object.keys(env).sort(), exe === 'powershell.exe'
        ? ['APPDATA', 'LOCALAPPDATA', 'SystemRoot', 'USERPROFILE'] : ['SystemRoot']);
      assert(Object.values(env).every(value => !String(value).includes('fixture-credential')));
    }

    // The owner check: an untrusted owner has its own exit code, apart from a script that failed.
    const trusted = () => privateWindowsAcl(checked, false, { trustedOwner: true });
    clearWindowsAclCacheForTest();
    trusted();
    const script = Buffer.from(calls.findLast(({ exe }) => exe === 'powershell.exe').args.at(-1), 'base64').toString('utf16le');
    assert.match(script, /\{ exit 3 \}$/, 'an untrusted owner must not exit as a failed script does');
    for (const [result, reason] of [
      [{ status: 3, stdout: '', stderr: '' }, 'powershell.exe exit 3'],
      [{ status: 1, stdout: '', stderr: 'secret C:\\x' }, 'powershell.exe exit 1'],
      [{ status: null, error: { code: 'ETIMEDOUT' } }, 'powershell.exe error ETIMEDOUT'],
      [{ status: 0, stdout: '', stderr: 'secret C:\\x' }, 'powershell.exe stderr'],
    ]) {
      ownerFault = () => result;
      refused(reason, trusted);
    }
    // Another folder under the same name by the time the owner was read.
    ownerFault = () => {
      fs.renameSync(checked, checked + '-checked');
      fs.mkdirSync(checked);
      return { status: 0, stdout: '', stderr: '' };
    };
    refused('changed during the check', trusted);
    ownerFault = undefined;

    const systemRoot = process.env.SystemRoot;
    process.env.SystemRoot = '';
    try { refused('no SystemRoot'); }
    finally { process.env.SystemRoot = systemRoot; }

    // The account name is kept after it was read once, so each case loads the module again.
    for (const [result, reason] of [
      [{ status: null, error: { code: 'ENOENT' } }, 'whoami.exe error ENOENT'],
      [{ status: 1, stdout: '', stderr: '' }, 'whoami.exe exit 1'],
      [{ status: 0, stdout: '', stderr: 'secret C:\\x' }, 'whoami.exe stderr'],
      [{ status: 0, stdout: 'nobody\r\n', stderr: '' }, 'whoami.exe output'],
    ]) {
      whoFault = result;
      delete require.cache[require.resolve('./lib/players')];
      refused(reason, () => require('./lib/players').privateWindowsAcl(checked));
    }
  } finally { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }); }
}

module.exports.cli = ok => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-api-keys-cli-'));
  const bin = path.join(__dirname, '..', 'bin', 'spar.js');
  const preload = path.join(__dirname, 'fakes', 'api-keys-cli.js');
  const env = { ...process.env, HOME: home, USERPROFILE: home, SPAR_HUB_DIR: path.join(home, 'hub'), NO_COLOR: '1' };
  const spawn = (args, input = '', extraEnv = {}) => {
    const r = child.spawnSync(process.execPath, ['--require', preload, ...args], {
      cwd: path.resolve(__dirname, '..'), env: { ...env, ...extraEnv },
      input, encoding: 'utf8', timeout: 120000,
    });
    assert(!r.error, r.error?.message);
    assert(outputIsSafe(r.stdout + r.stderr));
    return r;
  };
  const result = (args, input, extraEnv) => spawn([bin, ...args], input, extraEnv);
  const assertStoredSecret = (alias, secret) => {
    const checked = spawn(['-e', `
      const assert = require('node:assert/strict');
      const fs = require('node:fs');
      const keys = require('./lib/api-keys');
      const key = keys.resolve('anthropic', process.argv[1]);
      assert(keys.read('anthropic', key.id) === fs.readFileSync(0, 'utf8'), 'Saved key did not round-trip');
    `, alias], secret);
    assert.equal(checked.status, 0, checked.stderr);
  };
  const run = (args, input) => {
    const r = result(args, input);
    assert.equal(r.status, 0, r.stderr);
    return r;
  };
  const match = ['--auto', '--turns', '2', '--no-web'];
  try {
    const windows = child.spawnSync(process.execPath, ['-e', '(' + windowsStorage + ')()'], {
      cwd: path.resolve(__dirname, '..'), env: { ...env, ...credentials }, encoding: 'utf8', timeout: 20000,
    });
    assert.equal(windows.status, 0, windows.stderr || windows.error?.message);
    ok('Windows ACL caching respects expiry, file identity, change time, grants and refusals, and subprocesses get credential-free environments');
    const saved = result(['players', 'keys', 'add', provider, 'saved', '--stdin'], prefix + '-saved\n',
      { SPAR_TEST_FAIL_REGISTRY_DIR_SYNC: '1' });
    assert.equal(saved.status, 0, saved.stderr);
    assert.match(saved.stderr, /Added anthropic@saved/);
    assert.match(saved.stderr, /Warning: Claude API key registry saved, but durability could not be confirmed\./);
    const registryDir = path.join(home, '.spar', 'api-keys');
    const [key] = JSON.parse(fs.readFileSync(path.join(registryDir, 'registry.json'))).anthropic.keys;
    assert.equal(key.alias, 'saved');
    assert.equal(key.secretRef, windowsHost ? 'dpapi' : 'file');
    assertStoredSecret('saved', prefix + '-saved');
    ok('A directory sync failure after publication reports success with a warning and preserves the saved secret');
    const savedWithLock = result(['keys', 'add', provider, 'locked', '--stdin'], prefix + '-locked\n',
      { SPAR_TEST_FAIL_REGISTRY_UNLOCK: '1' });
    assert.equal(savedWithLock.status, 0, savedWithLock.stderr);
    assert.match(savedWithLock.stderr, /registry saved, but its lock could not be cleared/);
    const lockedKey = JSON.parse(fs.readFileSync(path.join(registryDir, 'registry.json'))).anthropic.keys
      .find(record => record.alias === 'locked');
    assert.equal(lockedKey?.secretRef, windowsHost ? 'dpapi' : 'file');
    fs.rmSync(path.join(registryDir, 'registry.lock'), { recursive: true, maxRetries: 5 });
    assertStoredSecret('locked', prefix + '-locked');
    ok('Registry lock cleanup failure preserves a published key and reports a warning');
    for (const alias of ['studio', 'lab']) {
      run(['keys', 'add', 'anthropic', alias, '--stdin'], prefix + '-' + alias + '\n');
      run(['players', 'budget', 'anthropic@' + alias, '--amount', '5', '--expires', freshExpiry()]);
    }
    run(['players', 'keys', 'default', 'anthropic', 'lab']);
    const list = run(['keys', 'list']).stderr;
    assert.match(list, /anthropic@studio \| auto off \| \$5\.00 left/);
    assert.match(list, /anthropic@lab \(default\) \| auto off \| \$5\.00 left/);
    const left = 'anthropic:' + model;
    const override = run([...match, '--left', left, '--right', left + '@lab', '--key', 'anthropic=studio', 'Fixture match']);
    assert.match(override.stdout, /Selected studio\. \[redacted\]/);
    assert.match(override.stderr, /Selected lab\. \[redacted\]/);
    run(['keys', 'auto', provider, 'lab', 'on']);
    const defaults = run([...match, '--left', left, '--right', provider + ':' + secondModel, 'Fixture default']);
    assert.match(defaults.stdout, /Selected lab\. \[redacted\]/);
    assert.doesNotMatch(defaults.stdout, /Selected studio/);
    const refusal = result([...match, '--code', '--left', left + '@studio', 'Fixture code match']);
    assert.notEqual(refusal.status, 0);
    assert.match(refusal.stderr, /Claude API players can only play chat matches/);
    assert.equal(result(['players', 'keys', 'add', 'anthropic', 'sample', '--key', 'invalid']).status, 2);
    const nonTtyRemove = result(['players', 'keys', 'remove', 'anthropic', 'studio']);
    assert.equal(nonTtyRemove.status, 2);
    assert.match(nonTtyRemove.stderr, /terminal to confirm/);

    const { openHub, sqlite } = require('../lib/hub/store');
    if (sqlite()) {
      const db = openHub(path.join(home, 'hub'));
      try {
        const records = db.prepare('SELECT raw_json FROM matches WHERE mode = ?').all('chat');
        assert.equal(records.length, 2);
        assert(outputIsSafe(JSON.stringify(records)));
        const first = records.map(row => JSON.parse(row.raw_json)).find(record => record.task === 'Fixture match');
        assert.deepEqual(first.players.map(player => player.requested_model), [model, model]);
      } finally { db.close(); }
    }
    const unknown = result([...match, '--left', left + '@missing', '--right', provider + ':' + secondModel + '@missing', '--key', 'anthropic=studio', 'Fixture unknown']);
    assert.match(unknown.stderr, /Unknown Claude API key alias/);
    assert.doesNotMatch(unknown.stdout + unknown.stderr, /Selected studio/);
    assert.match(result(['keys', 'list', 'unknown-provider']).stderr, /Use anthropic, gemini, openai or local as the API key provider/);
    assert.match(result(['players', 'budget', 'unknown-provider']).stderr, /Use anthropic, gemini, openai or local as the API key provider/);
    assert.match(result(['--key', 'unknown-provider=lab']).stderr, /Use --key anthropic=<alias>, --key gemini=<alias> or --key openai=<alias> once per match/);
    assert.match(result(['--key', 'anthropic=lab', '--key', 'anthropic=studio']).stderr, /once per match/);
    ok('CLI matches honor explicit aliases, run-level keys and defaults, and refuse Claude API code matches');

    const mixed = result([...match, '--left', 'claude', '--right', left + '@studio',
      '--use-api-keys', 'Fixture mixed match'], '', {
      PATH: [path.join(__dirname, 'fakes', 'bin'), path.dirname(process.execPath), process.env.PATH].join(path.delimiter),
      CLAUDE_CONFIG_DIR: path.join(home, '.claude'),
      FAKE_STATE: home,
      ANTHROPIC_API_KEY: studioKey,
      ANTHROPIC_AUTH_TOKEN: labKey,
    });
    assert.equal(mixed.status, 0, mixed.stderr);
    const childKeys = fs.readFileSync(path.join(home, 'keys-claude'), 'utf8');
    assert.doesNotMatch(childKeys, /ANTHROPIC_(?:API_KEY|AUTH_TOKEN)/);
    ok('A managed Claude API match keeps Anthropic credentials out of the companion CLI environment');
    run(['keys', 'rename', provider, 'studio', 'maple']);
    run(['keys', 'auto', provider, 'maple', 'on']);
    run(['players', 'budget', 'anthropic@maple', '--cap', '6', '--until', freshExpiry()]);
    assert.match(run(['players', 'keys', 'list', provider]).stderr, /anthropic@maple \| auto on \| \$5\./);
    run(['players', 'budget', 'anthropic@maple', '--off']);
    assert.match(run(['keys', 'list', provider]).stderr, /anthropic@maple \| auto on \| no budget/);

  } finally { fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 }); }
};

// Simulate an installed host item without allowing any subprocess to run.
module.exports.keychainGuard = () => {
  const result = child.spawnSync(process.execPath, ['-e', `
    const assert = require('node:assert/strict');
    const child = require('node:child_process');
    Object.defineProperty(process, 'platform', { value: 'darwin' });
    const launched = [];
    child.spawnSync = file => {
      launched.push(file);
      return { status: 0, stdout: 'fixture-host-item' };
    };
    const { legacyExists, legacyPresent, store } = require('./lib/api-key-store');
    const found = [legacyExists(), legacyPresent()];
    assert.deepEqual(launched, [], 'Legacy lookup must never launch /usr/bin/security');
    assert.deepEqual(found, [false, false]);
    const managed = store('anthropic', { id: 'fixture', secretRef: 'keychain' });
    assert.throws(() => managed.read(), /Could not read the Keychain entry/);
    assert.throws(() => managed.write('fixture-key'), /Keychain access is disabled/);
    assert.throws(() => managed.remove(), /Keychain access is disabled/);
    assert.deepEqual(launched, [], 'Managed storage must never launch /usr/bin/security');
  `], { cwd: path.resolve(__dirname, '..'), env: process.env, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr || result.error?.message);
};

module.exports.selection = ok => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-key-selection-'));
  const bin = path.join(__dirname, '..', 'bin', 'spar.js');
  const preload = path.join(__dirname, 'fakes', 'api-keys-cli.js');
  const run = (args, input, extraEnv = {}) => {
    const result = child.spawnSync(process.execPath, ['--require', preload, bin, ...args], {
      env: { ...process.env, HOME: home, USERPROFILE: home, SPAR_HUB_DIR: path.join(home, 'hub'), NO_COLOR: '1',
        FAKE_STATE: home, CODEX_HOME: path.join(home, 'codex'), CLAUDE_CONFIG_DIR: path.join(home, 'claude'),
        PATH: [path.join(__dirname, 'fakes', 'bin'), path.dirname(process.execPath), process.env.PATH].join(path.delimiter),
        ...extraEnv },
      input, encoding: 'utf8', timeout: 120000,
    });
    assert.ifError(result.error);
    assert(outputIsSafe(result.stderr + result.stdout));
    return result;
  };
  const left = provider + ':' + model;
  const match = id => run(['--auto', '--turns', '2', '--no-web', '--left', id, '--right', id.replace(model, secondModel), 'Fixture selection']);
  const checks = {
    default: () => {
      { const r = run(['keys', 'add', provider, 'studio', '--stdin'], prefix + '-studio'); assert.equal(r.status, 0, 'stderr: ' + r.stderr + '\nstdout: ' + r.stdout); }
      assert.match(run(['keys', 'list']).stderr, /anthropic@studio \(default\) \| auto on/);
      const configured = run(['keys', 'budget', provider, '--amount', '5', '--expires', freshExpiry()]);
      assert.equal(configured.status, 0, configured.stderr);
      const first = match(left);
      assert.equal(first.status, 0, 'stderr: ' + first.stderr + '\nstdout: ' + first.stdout);
      assert.match(first.stdout, /Selected studio/);
      { const r = run(['keys', 'add', provider, 'lab', '--stdin'], prefix + '-lab'); assert.equal(r.status, 0, 'stderr: ' + r.stderr + '\nstdout: ' + r.stdout); }
      const list = run(['keys', 'list']).stderr;
      assert.match(list, /anthropic@studio \(default\) \| auto on/);
      assert.match(list, /anthropic@lab \| auto off/);
    },
    auto: () => {
      for (const alias of ['studio', 'lab']) {
        { const r = run(['keys', 'add', provider, alias, '--stdin'], prefix + '-' + alias); assert.equal(r.status, 0, 'stderr: ' + r.stderr + '\nstdout: ' + r.stdout); }
        { const r = run(['players', 'budget', provider + '@' + alias, '--amount', '5', '--expires', freshExpiry()]); assert.equal(r.status, 0, 'stderr: ' + r.stderr + '\nstdout: ' + r.stdout); }
      }
      { const r = run(['keys', 'default', provider, 'studio']); assert.equal(r.status, 0, 'stderr: ' + r.stderr + '\nstdout: ' + r.stdout); }
      { const r = run(['keys', 'auto', provider + '@studio', 'off']); assert.equal(r.status, 0, 'stderr: ' + r.stderr + '\nstdout: ' + r.stdout); }
      { const r = run(['keys', 'auto', provider, 'lab', 'on']); assert.equal(r.status, 0, 'stderr: ' + r.stderr + '\nstdout: ' + r.stdout); }
      const updated = run(['keys', 'budget', provider, '--amount', '6', '--expires', freshExpiry()]);
      assert.equal(updated.status, 0, updated.stderr);
      assert.match(run(['keys', 'list']).stderr, /anthropic@studio \(default\) \| auto off \| \$6\.00 left/);
      const refused = match(left);
      assert.notEqual(refused.status, 0);
      assert.match(refused.stderr, /auto-pick off.*spar keys auto anthropic@studio on.*spar keys default anthropic/);
      const pinned = match(left + '@studio');
      assert.equal(pinned.status, 0, pinned.stderr);
      assert.match(pinned.stdout, /Selected studio/);
      { const r = run(['keys', 'auto', provider + '@studio', 'on']); assert.equal(r.status, 0, 'stderr: ' + r.stderr + '\nstdout: ' + r.stdout); }
      { const r = run(['keys', 'auto', provider + '@lab', 'off']); assert.equal(r.status, 0, 'stderr: ' + r.stderr + '\nstdout: ' + r.stdout); }
      for (const command of [['keys', 'list'], ['doctor']]) {
        const output = run(command).stderr;
        assert.match(output, /anthropic@studio \(default\) \| auto on/);
        assert.match(output, /anthropic@lab \| auto off/);
      }
      assert.match(match(left).stdout, /Selected studio/);
    },
    legacy: () => {
      const fixture = { SPAR_TEST_LEGACY_API_KEY: prefix + '-previous' };
      const added = run(['keys', 'add', provider, 'studio', '--stdin'], studioKey, fixture);
      assert.equal(added.status, 0, added.stderr);
      const list = run(['keys', 'list'], '', fixture);
      assert.equal(list.status, 0, list.stderr);
      assert.match(list.stderr, /anthropic@default \(default\) \| auto on/);
      assert.match(list.stderr, /anthropic@studio \| auto off/);
    },
    advice: () => {
      assert.match(match(left).stderr, /spar keys add anthropic <alias>.*spar keys budget anthropic@<alias>/);
      const invalidBudget = run(['keys', 'budget', provider, '--cap', '1']);
      assert.notEqual(invalidBudget.status, 0);
      assert.match(invalidBudget.stderr, /Run spar keys budget anthropic --amount <usd> --expires <date>/);
    },
  };
  try {
    for (const [name, check] of Object.entries(checks)) {
      fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
      fs.mkdirSync(home);
      check();
      ok('CLI verifies API key ' + name);
    }
  } finally { fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 }); }
};

module.exports.concurrent = async ok => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-api-key-race-'));
  const env = { ...process.env, HOME: home, USERPROFILE: home, SPAR_HUB_DIR: path.join(home, 'hub') };
  const preload = require.resolve('./fakes/api-keys-cli');
  const children = [];
  function worker(script, args = []) {
    const proc = child.spawn(process.execPath, ['--require', preload, '-e', script, ...args], {
      cwd: path.resolve(__dirname, '..'), env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    const messages = [];
    let output = '';
    for (const stream of [proc.stdout, proc.stderr]) stream.on('data', chunk => { output += chunk; });
    proc.on('message', message => messages.push(message));
    const watchdog = setTimeout(() => proc.kill(), 120000);
    proc.on('error', () => { /* The close status below reports spawn failure. */ });
    const done = new Promise(resolve => proc.once('close', code => {
      clearTimeout(watchdog);
      resolve(code);
    }));
    children.push({ proc, done });
    return { proc, messages, done, safe: () => outputIsSafe(output), diagnostic: () => safeOutput(output) };
  }
  try {
    const released = worker(`
      const assert = require('node:assert/strict');
      const fs = require('node:fs');
      const path = require('node:path');
      const budget = require('./lib/anthropic-budget');
      const dir = path.join(process.env.HOME, 'released-lock');
      const lock = path.join(dir, 'budget.lock');
      const paths = { dir, lock, windows: true };
      Object.defineProperty(process, 'platform', { value: 'win32' });
      const held = budget.lockSync(paths);
      const rename = fs.renameSync;
      let raced = false;
      fs.renameSync = (from, to) => {
        if (to === lock && !raced) {
          raced = true;
          // Windows reported a collision. The holder releases before the waiter can inspect it.
          budget.unlock(held);
          throw Object.assign(new Error('Fixture Windows rename collision'), { code: 'EPERM' });
        }
        return rename(from, to);
      };
      const acquired = budget.lockSync(paths);
      assert(raced);
      assert.equal(acquired, lock);
      budget.unlock(acquired);
      assert(!fs.existsSync(lock));
    `);
    assert.equal(await released.done, 0, released.diagnostic());
    assert(released.safe());
    ok('A Windows lock waiter can acquire the lock after the holder releases during a rename collision');
    const setup = worker(`
      const keys = require('./lib/api-keys');
      const budget = require('./lib/anthropic-budget');
      keys.add('anthropic', 'maple', 'fixture-credential-maple');
      budget.configure(['--cap', '1', '--until', process.argv[1]], () => {}, keys.budgetPaths('anthropic', 'maple'));
    `, [freshExpiry()]);
    assert.equal(await setup.done, 0, setup.diagnostic());
    const reserve = `
      const keys = require('./lib/api-keys');
      const budget = require('./lib/anthropic-budget');
      const provider = 'anthropic';
      const key = keys.resolve(provider, 'maple');
      const paths = keys.ledger(provider, key);
      process.send('ready');
      process.once('message', async () => {
        try {
          await budget.charge('fixture', budget.scale, () => async (_until, settle) => {
            process.send('reserved');
            await new Promise(resolve => process.once('message', resolve));
            settle({ cost: budget.scale / 2 });
          }, paths, action => keys.withActive(provider, key.id, action));
          process.send('settled', () => process.disconnect());
        } catch (error) {
          process.send(error.budgetUnavailable && error.message.includes('exceed') ? 'unaffordable' : 'unexpected',
            () => process.disconnect());
        }
      });
    `;
    const first = worker(reserve);
    const second = worker(reserve);
    await Promise.all([first, second].map(racer => Promise.race([
      new Promise(resolve => racer.proc.once('message', resolve)), racer.done,
    ])));
    assert.deepEqual(first.messages, ['ready']);
    assert.deepEqual(second.messages, ['ready']);
    const outcome = racer => Promise.race([new Promise(resolve => racer.proc.once('message', resolve)), racer.done]);
    const outcomes = [outcome(first), outcome(second)];
    first.proc.send('start');
    second.proc.send('start');
    const results = await Promise.all(outcomes);
    assert.deepEqual([...results].sort(), ['reserved', 'unaffordable']);

    // Edit from another process while the winning request still holds its reservation.
    const change = worker(`
      const keys = require('./lib/api-keys');
      const provider = 'anthropic';
      const key = keys.resolve(provider, 'maple');
      keys.edit('rename', provider, 'maple', 'willow');
      keys.edit('remove', provider, 'willow', undefined, key.id);
    `);
    assert.equal(await change.done, 0, change.diagnostic());
    const winner = results[0] === 'reserved' ? first : second;
    winner.proc.send('finish');
    assert.deepEqual(await Promise.all([first.done, second.done]), [0, 0]);
    assert.equal(winner.messages.at(-1), 'settled');
    const root = path.join(home, '.spar', 'api-keys');
    const [key] = JSON.parse(fs.readFileSync(path.join(root, 'registry.json'))).anthropic.keys;
    assert.equal(key.alias, 'willow');
    assert.equal(key.removed, 'deleted');
    const ledger = path.join(root, key.ledgerDir);
    const state = JSON.parse(fs.readFileSync(path.join(ledger, 'budget.json')));
    assert.equal(state.calls, 1);
    assert.equal(state.spent_usd, 0.5);
    assert(!fs.existsSync(path.join(ledger, 'secret')));
    assert(outputIsSafe(fs.readFileSync(path.join(ledger, 'spend.log'), 'utf8')));
    assert([setup, first, second, change].every(proc => proc.safe()));
    ok('Only one process reserves the last affordable call and settles after another process renames and removes its key');
  } finally {
    for (const { proc } of children) if (proc.exitCode === null && proc.signalCode === null) proc.kill();
    await Promise.all(children.map(({ done }) => done));
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  }
};
