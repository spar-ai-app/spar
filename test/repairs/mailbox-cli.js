'use strict';

let sqlite;
try { sqlite = require('node:sqlite'); } catch { sqlite = null; }
if (sqlite === null) {
  console.log('skipped: this Node has no node:sqlite');
  process.exit(0);
}

const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-mailbox-'));
const home = path.join(root, 'home');
fs.mkdirSync(home, { recursive: true });
const BIN = path.join(__dirname, '../../bin/spar.js');
const { makeKeyFile } = require('../../lib/hub/mailbox-cli');

function makeEnv(overrides = {}) {
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    SPAR_TEST_DISABLE_API_KEYCHAIN: '1',
    NODE_NO_WARNINGS: '1',
    SPAR_PLAYER: undefined,
    SPAR_HUB_DIR: undefined,
    ...overrides
  };
  for (const key of Object.keys(env)) {
    if (env[key] === undefined) delete env[key];
  }
  return env;
}

function run(args, { input, env } = {}) {
  const result = spawnSync(process.execPath, [BIN, 'mailbox', ...args, '--json'], {
    input: input ?? '',
    encoding: 'utf8',
    timeout: 60000,
    env: makeEnv(env)
  });
  return { status: result.status, answer: JSON.parse(result.stdout), stdout: result.stdout, stderr: result.stderr };
}

function keyFile(role) {
  return path.join(root, role + '.key');
}

function message(change = {}) {
  return {
    schema: 'spar.handoff/1',
    scope: 'S',
    id: 'a1',
    from: 'planner',
    to: 'builder',
    type: 'proposal',
    result: 'made up',
    at: '2026-12-25T10:00:00Z',
    ...change
  };
}

async function test(name, fn) {
  try {
    await fn();
    console.log('ok - ' + name);
  } catch (error) {
    console.log('not ok - ' + name);
    console.error(error);
    process.exitCode = 1;
  }
}


function expectError(result, code) {
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.ok(result.answer && result.answer.error, 'expected an error answer');
  assert.equal(result.answer.error.code, code);
  return result;
}

function listMessages(answer) {
  if (Array.isArray(answer)) return answer;
  if (answer && Array.isArray(answer.messages)) return answer.messages;
  if (answer && Array.isArray(answer.entries)) return answer.entries;
  if (answer && Array.isArray(answer.items)) return answer.items;
  if (answer && Array.isArray(answer.list)) return answer.list;
  assert.fail('list answer has no message array: ' + JSON.stringify(answer));
}

function spawnPublish(key, envelope) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [
      BIN, 'mailbox', 'publish', '--scope', 'S', '--key-file', key, '--file', '-', '--json'
    ], { encoding: 'utf8', env: makeEnv() });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => child.kill(), 60000);
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.stdin.on('error', () => {});
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      let answer;
      try {
        answer = JSON.parse(stdout);
      } catch (error) {
        reject(error);
        return;
      }
      resolve({ status: code, answer, stdout, stderr });
    });
    child.stdin.end(JSON.stringify(envelope));
  });
}

async function main() {
  try {
    await test('1 role add creates key roles without leaking keys', async () => {
      for (const role of ['planner', 'builder', 'reviewer']) {
        const file = keyFile(role);
        const result = run(['role', 'add', 'S', role, '--new-key-file', file]);
        assert.equal(result.status, 0, result.stdout + result.stderr);
        assert.equal(result.answer.by, 'key');
        const key = fs.readFileSync(file, 'utf8').trim();
        assert.ok(key.length > 0);
        assert.ok(!result.stdout.includes(key), 'stdout leaks the key');
        assert.ok(!result.stderr.includes(key), 'stderr leaks the key');
        if (process.platform !== 'win32') {
          assert.equal(fs.statSync(file).mode & 0o777, 0o600);
        }
      }
    });

    await test('2 role add with existing key file is invalid', async () => {
      const before = fs.readFileSync(keyFile('planner'), 'utf8');
      const result = run(['role', 'add', 'S', 'other', '--new-key-file', keyFile('planner')]);
      expectError(result, 'mailbox_invalid');
      assert.equal(fs.readFileSync(keyFile('planner'), 'utf8'), before);
      const list = run(['role', 'list', 'S']);
      assert.equal(list.status, 0, list.stdout + list.stderr);
      assert.ok(Array.isArray(list.answer.roles));
      assert.equal(list.answer.roles.some((entry) => entry.role === 'other'), false);
    });

    await test('3 duplicate role add conflicts and leaves no file', async () => {
      const file = path.join(root, 'planner-again.key');
      assert.equal(fs.existsSync(file), false);
      const result = run(['role', 'add', 'S', 'planner', '--new-key-file', file]);
      expectError(result, 'mailbox_conflict');
      assert.equal(fs.existsSync(file), false);
    });

    await test('4 key file inside a git folder is refused', async () => {
      const gitDir = path.join(root, 'gitwork');
      fs.mkdirSync(gitDir, { recursive: true });
      fs.writeFileSync(path.join(gitDir, '.git'), '');
      const first = path.join(gitDir, 'key.key');
      let result = run(['role', 'add', 'S', 'gitone', '--new-key-file', first]);
      expectError(result, 'mailbox_invalid');
      assert.equal(fs.existsSync(first), false);
      const sub = path.join(gitDir, 'sub');
      fs.mkdirSync(sub, { recursive: true });
      const second = path.join(sub, 'key.key');
      result = run(['role', 'add', 'S', 'gittwo', '--new-key-file', second]);
      expectError(result, 'mailbox_invalid');
      assert.equal(fs.existsSync(second), false);
    });

    await test('5 publish from stdin and from a file', async () => {
      let result = run(['publish', '--scope', 'S', '--key-file', keyFile('planner'), '--file', '-'], {
        input: JSON.stringify(message())
      });
      assert.equal(result.status, 0, result.stdout + result.stderr);
      assert.equal(result.answer.sequence, 1);
      assert.equal(result.answer.duplicate, false);
      result = run(['publish', '--scope', 'S', '--key-file', keyFile('planner'), '--file', '-'], {
        input: JSON.stringify(message())
      });
      assert.equal(result.status, 0, result.stdout + result.stderr);
      assert.equal(result.answer.sequence, 1);
      assert.equal(result.answer.duplicate, true);
      const file = path.join(root, 'message.json');
      fs.writeFileSync(file, JSON.stringify(message()));
      result = run(['publish', '--scope', 'S', '--key-file', keyFile('planner'), '--file', file]);
      assert.equal(result.status, 0, result.stdout + result.stderr);
      assert.equal(result.answer.sequence, 1);
      assert.equal(result.answer.duplicate, true);
    });

    await test('6 same id with another result conflicts', async () => {
      const result = run(['publish', '--scope', 'S', '--key-file', keyFile('planner'), '--file', '-'], {
        input: JSON.stringify(message({ result: 'different result' }))
      });
      expectError(result, 'mailbox_conflict');
    });

    await test('7 publish with reviewer key as planner is no role', async () => {
      const result = run(['publish', '--scope', 'S', '--key-file', keyFile('reviewer'), '--file', '-'], {
        input: JSON.stringify(message())
      });
      expectError(result, 'mailbox_no_role');
    });

    await test('8 list, ack and status', async () => {
      let result = run(['list', '--scope', 'S', '--key-file', keyFile('builder')]);
      assert.equal(result.status, 0, result.stdout + result.stderr);
      const messages = listMessages(result.answer);
      assert.equal(messages.length, 1);
      assert.equal(messages[0].id, 'a1');
      result = run(['list', '--scope', 'S', '--key-file', keyFile('reviewer')]);
      assert.equal(result.status, 0, result.stdout + result.stderr);
      assert.equal(listMessages(result.answer).length, 0);
      result = run(['ack', '--scope', 'S', '--key-file', keyFile('builder'), '--id', 'a1', '--from', 'planner', '--ref', 'decision 1']);
      assert.equal(result.status, 0, result.stdout + result.stderr);
      result = run(['status', '--scope', 'S', '--key-file', keyFile('planner')]);
      assert.equal(result.status, 0, result.stdout + result.stderr);
      assert.equal(result.answer.sent.acknowledged, 1);
    });

    await test('9 list after zero shows acknowledged message', async () => {
      const result = run(['list', '--scope', 'S', '--key-file', keyFile('builder'), '--after', '0']);
      assert.equal(result.status, 0, result.stdout + result.stderr);
      const messages = listMessages(result.answer);
      assert.equal(messages.length, 1);
      assert.equal(messages[0].id, 'a1');
      assert.equal(messages[0].acknowledged, true);
    });

    await test('10 invalid list options are mailbox_invalid', async () => {
      const cases = [
        ['list', '--scope', 'S', '--key-file', keyFile('builder'), '--after', 'x'],
        ['list', '--scope', 'S', '--key-file', keyFile('builder'), '--limit', '0'],
        ['list', '--scope', 'S', '--key-file', keyFile('builder'), '--made-up-secret'],
        ['list', '--key-file', keyFile('builder')]
      ];
      for (const args of cases) {
        const result = run(args);
        expectError(result, 'mailbox_invalid');
        assert.ok(!result.stdout.includes('made-up-secret'));
        assert.ok(!result.stderr.includes('made-up-secret'));
      }
    });

    await test('11 non-JSON publish input is invalid and not echoed', async () => {
      const text = 'not json {{{ secret-publish-text';
      const result = run(['publish', '--scope', 'S', '--key-file', keyFile('planner'), '--file', '-'], { input: text });
      expectError(result, 'mailbox_invalid');
      assert.ok(!result.stdout.includes(text));
      assert.ok(!result.stderr.includes(text));
    });

    await test('12 bad and missing key files are no role', async () => {
      if (process.platform !== 'win32') {
        const loose = path.join(root, 'loose.key');
        fs.writeFileSync(loose, fs.readFileSync(keyFile('planner'), 'utf8'));
        fs.chmodSync(loose, 0o644);
        let result = run(['list', '--scope', 'S', '--key-file', loose]);
        expectError(result, 'mailbox_no_role');
        const link = path.join(root, 'link.key');
        fs.symlinkSync(keyFile('planner'), link);
        result = run(['list', '--scope', 'S', '--key-file', link]);
        expectError(result, 'mailbox_no_role');
      }
      const missing = path.join(root, 'missing.key');
      assert.equal(fs.existsSync(missing), false);
      const result = run(['list', '--scope', 'S', '--key-file', missing]);
      expectError(result, 'mailbox_no_role');
    });

    await test('13 SPAR_PLAYER is refused with no role', async () => {
      let result = run(['role', 'list', 'S'], { env: { SPAR_PLAYER: '1' } });
      expectError(result, 'mailbox_no_role');
      result = run(['publish', '--scope', 'S', '--key-file', keyFile('planner'), '--file', '-'], {
        input: JSON.stringify(message()),
        env: { SPAR_PLAYER: '1' }
      });
      expectError(result, 'mailbox_no_role');
      result = run(['list', '--scope', 'S', '--key-file', keyFile('builder')], { env: { SPAR_PLAYER: '1' } });
      expectError(result, 'mailbox_no_role');
    });

    await test('14 unknown account label is invalid and not echoed', async () => {
      const result = run(['role', 'add', 'S', 'x', '--account', 'no such label']);
      expectError(result, 'mailbox_invalid');
      assert.ok(!result.stdout.includes('no such label'));
      assert.ok(!result.stderr.includes('no such label'));
    });

    await test('15 local account cannot hold a role', async () => {
      const created = spawnSync(process.execPath, [BIN, 'account', 'add', 'local', 'Desk chat'], {
        encoding: 'utf8',
        timeout: 60000,
        env: makeEnv()
      });
      assert.equal(created.status, 0, created.stdout + created.stderr);
      const result = run(['role', 'add', 'S', 'x', '--account', 'Desk chat']);
      expectError(result, 'mailbox_invalid');
    });

    await test('16 concurrent publishes get distinct contiguous sequences', async () => {
      const sequences = [];
      for (let i = 1; i <= 6; i++) {
        const mPromise = spawnPublish(keyFile('planner'), message({ id: 'm' + i, from: 'planner', to: 'builder' }));
        const pPromise = spawnPublish(keyFile('reviewer'), message({ id: 'p' + i, from: 'reviewer', to: 'builder' }));
        const pair = await Promise.all([mPromise, pPromise]);
        assert.equal(pair[0].status, 0, pair[0].stdout + pair[0].stderr);
        assert.equal(pair[1].status, 0, pair[1].stdout + pair[1].stderr);
        sequences.push(pair[0].answer.sequence, pair[1].answer.sequence);
      }
      assert.equal(sequences.length, 12);
      const sorted = [...sequences].sort((a, b) => a - b);
      assert.equal(new Set(sorted).size, 12);
      for (let i = 1; i < sorted.length; i++) {
        assert.equal(sorted[i], sorted[i - 1] + 1);
      }
    });

    await test('18 a link into a Git folder is refused', async () => {
      if (process.platform === 'win32') return;
      const gitwork = path.join(root, 'gitwork');
      const sub = path.join(gitwork, 'sub');
      fs.mkdirSync(sub, { recursive: true });
      fs.writeFileSync(path.join(gitwork, '.git'), '');
      const links = path.join(root, 'links');
      fs.mkdirSync(links, { recursive: true });
      const linkDir = path.join(links, 'keys');
      fs.symlinkSync(sub, linkDir);
      let result = run(['role', 'add', 'S', 'linked', '--new-key-file', path.join(linkDir, 'linked.key')]);
      expectError(result, 'mailbox_invalid');
      assert.equal(fs.existsSync(path.join(sub, 'linked.key')), false);
      const copied = path.join(gitwork, 'copied.key');
      fs.writeFileSync(copied, fs.readFileSync(keyFile('planner'), 'utf8'), { mode: 0o600 });
      fs.chmodSync(copied, 0o600);
      result = run(['list', '--scope', 'S', '--key-file', copied]);
      expectError(result, 'mailbox_no_role');
      const target = path.join(root, 'target.txt');
      fs.writeFileSync(target, 'keep me');
      fs.symlinkSync(target, path.join(root, 'planted.key'));
      result = run(['role', 'add', 'S', 'planted', '--new-key-file', path.join(root, 'planted.key')]);
      expectError(result, 'mailbox_invalid');
      assert.equal(fs.readFileSync(target, 'utf8'), 'keep me');
    });

    await test('19 a sender killed before and after the message is stored', async () => {
      function killChild(id, killOnCommit) {
        const storePath = path.join(__dirname, '../../lib/hub/store');
        const mailboxStorePath = path.join(__dirname, '../../lib/hub/mailbox-store');
        const mailboxRolesPath = path.join(__dirname, '../../lib/hub/mailbox-roles');
        const script =
          'const { openHub } = require(' + JSON.stringify(storePath) + ');\n' +
          'const mailboxStore = require(' + JSON.stringify(mailboxStorePath) + ');\n' +
          'const { roleOf } = require(' + JSON.stringify(mailboxRolesPath) + ');\n' +
          'const fs = require("node:fs");\n' +
          'const db = openHub();\n' +
          'const key = fs.readFileSync(' + JSON.stringify(keyFile('planner')) + ', "utf8").trim();\n' +
          'const who = { scope: "S", role: roleOf(db, { scope: "S", key: key }), key: key };\n' +
          'const envelope = { schema: "spar.handoff/1", scope: "S", id: ' + JSON.stringify(id) + ', from: "planner", to: "builder", type: "proposal", result: "made up", at: "2026-12-25T10:00:00Z" };\n' +
          (killOnCommit
            ? 'const originalExec = db.exec.bind(db);\n' +
              'db.exec = function (sql, ...args) {\n' +
              '  if (typeof sql === "string" && sql.trimStart().toUpperCase().startsWith("COMMIT")) { process.kill(process.pid, "SIGKILL"); return; }\n' +
              '  return originalExec(sql, ...args);\n' +
              '};\n'
            : '') +
          'const result = mailboxStore.publish(db, who, envelope);\n' +
          (killOnCommit ? 'console.log(JSON.stringify(result));\n' : 'process.kill(process.pid, "SIGKILL");\n');
        return spawnSync(process.execPath, ['-e', script], {
          encoding: 'utf8',
          timeout: 60000,
          env: makeEnv()
        });
      }
      const before = killChild('k1', true);
      assert.notEqual(before.status, 0, before.stdout + before.stderr);
      if (process.platform !== 'win32') assert.equal(before.signal, 'SIGKILL');
      let result = run(['publish', '--scope', 'S', '--key-file', keyFile('planner'), '--file', '-'], {
        input: JSON.stringify(message({ id: 'k1' }))
      });
      assert.equal(result.status, 0, result.stdout + result.stderr);
      assert.equal(result.answer.duplicate, false);
      const after = killChild('k2', false);
      assert.notEqual(after.status, 0, after.stdout + after.stderr);
      if (process.platform !== 'win32') assert.equal(after.signal, 'SIGKILL');
      result = run(['publish', '--scope', 'S', '--key-file', keyFile('planner'), '--file', '-'], {
        input: JSON.stringify(message({ id: 'k2' }))
      });
      assert.equal(result.status, 0, result.stdout + result.stderr);
      assert.equal(result.answer.duplicate, true);
      result = run(['list', '--scope', 'S', '--key-file', keyFile('builder'), '--after', '0']);
      assert.equal(result.status, 0, result.stdout + result.stderr);
      const messages = listMessages(result.answer);
      assert.equal(messages.filter((entry) => entry.id === 'k2').length, 1);
    });

    await test('20 a remote account can hold a role', async () => {
      const storePath = path.join(__dirname, '../../lib/hub/store');
      const script =
        'const { openHub, addAccount } = require(' + JSON.stringify(storePath) + ');\n' +
        'const db = openHub();\n' +
        'addAccount(db, "remote", "Phone chat", new Date().toISOString(), "phone-1");\n' +
        'db.close();\n';
      const created = spawnSync(process.execPath, ['-e', script], {
        encoding: 'utf8',
        timeout: 60000,
        env: makeEnv()
      });
      assert.equal(created.status, 0, created.stdout + created.stderr);
      const result = run(['role', 'add', 'S', 'phone', '--account', 'Phone chat']);
      assert.equal(result.status, 0, result.stdout + result.stderr);
      assert.equal(result.answer.by, 'account');
    });

    await test('21 the mailbox is not part of search and export', async () => {
      const published = run(['publish', '--scope', 'S', '--key-file', keyFile('planner'), '--file', '-'], {
        input: JSON.stringify(message({ id: 'z1', result: 'zebralantern' }))
      });
      assert.equal(published.status, 0, published.stdout + published.stderr);
      const search = spawnSync(process.execPath, [BIN, 'history', 'search', 'zebralantern', '--as', 'Desk chat'], {
        encoding: 'utf8',
        timeout: 60000,
        env: makeEnv()
      });
      assert.equal(search.status, 0, search.stdout + search.stderr);
      assert.ok(!(search.stdout || '').includes('made up'), search.stdout + search.stderr);
      assert.ok(!(search.stdout || '').includes('"z1"'), search.stdout + search.stderr);
      assert.ok(!(search.stdout || '').includes('zebralantern'), search.stdout + search.stderr);
      const matches = spawnSync(process.execPath, [BIN, 'history', 'matches'], {
        encoding: 'utf8',
        timeout: 60000,
        env: makeEnv()
      });
      assert.equal(matches.status, 0, matches.stdout + matches.stderr);
      assert.ok(!(matches.stdout || '').includes('zebralantern'), matches.stdout + matches.stderr);
      const out = path.join(root, 'exported');
      const exported = spawnSync(process.execPath, [BIN, 'hub', 'export', out], {
        encoding: 'utf8',
        timeout: 60000,
        env: makeEnv()
      });
      assert.equal(exported.status, 0, exported.stdout + exported.stderr);
      const needle = Buffer.from('zebralantern');
      const data = fs.readFileSync(out);
      assert.ok(data.length > 0);
      assert.ok(!data.includes(needle));
    });

    await test('23 a key file that was only partly written is refused', async () => {
      const file = path.join(root, 'part.key');
      const realWriteSync = fs.writeSync;
      const realWriteFileSync = fs.writeFileSync;
      fs.writeSync = (fd, data, ...rest) => realWriteSync(fd, String(data).slice(0, 10));
      fs.writeFileSync = (target, data, ...rest) => typeof target === 'number' ? realWriteFileSync(target, String(data).slice(0, 10)) : realWriteFileSync(target, data, ...rest);
      try {
        assert.throws(() => makeKeyFile(file, 'usage'), /cannot be kept private/);
        assert.equal(fs.existsSync(file), false);
      } finally {
        fs.writeSync = realWriteSync;
        fs.writeFileSync = realWriteFileSync;
      }
    });

    await test('22 status by id', async () => {
      let result = run(['status', '--scope', 'S', '--key-file', keyFile('planner'), '--id', 'a1']);
      assert.equal(result.status, 0, result.stdout + result.stderr);
      assert.equal(result.answer.message.acknowledged, true);
      result = run(['status', '--scope', 'S', '--key-file', keyFile('planner'), '--id', 'nothing-here']);
      expectError(result, 'mailbox_not_found');
      assert.ok(!result.stdout.includes('nothing-here'));
      assert.ok(!result.stderr.includes('nothing-here'));
    });

    await test('17 role remove reviewer then reviewer list is no role', async () => {
      let result = run(['role', 'remove', 'S', 'reviewer']);
      assert.equal(result.status, 0, result.stdout + result.stderr);
      result = run(['list', '--scope', 'S', '--key-file', keyFile('reviewer')]);
      expectError(result, 'mailbox_no_role');
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
}

main();
