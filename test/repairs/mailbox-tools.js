'use strict';

let sqlite;
try { sqlite = require('node:sqlite'); } catch { sqlite = null; }

if (sqlite === null) {
  console.log('skipped: this Node has no node:sqlite');
  process.exit(0);
}

const { DatabaseSync } = sqlite;
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { addMailboxTools } = require('../../lib/hub/mailbox-tools');
const { addRole, removeRole } = require('../../lib/hub/mailbox-roles');
const mailboxRoles = require('../../lib/hub/mailbox-roles');
const { openHub, addAccount } = require('../../lib/hub/store');
const { visibleRemoteTools, createMcpHandler } = require('../../lib/remote/bridge');

function pickExport(names) {
  for (const name of names) {
    if (typeof mailboxRoles[name] === 'function') {
      return mailboxRoles[name];
    }
  }
  return undefined;
}

function ensureRolesTableMaybe(db) {
  const names = [
    'ensureMailboxRoles',
    'ensureRolesTable',
    'createMailboxRolesTable',
    'createRolesTable',
    'ensureTable',
    'initMailboxRoles',
  ];
  for (const name of names) {
    if (typeof mailboxRoles[name] === 'function') {
      try {
        mailboxRoles[name](db);
      } catch {
        // Role helpers below also create the table when needed.
      }
      return;
    }
  }
}

function addRoleWith(db, fields) {
  ensureRolesTableMaybe(db);
  const addRoleFn = pickExport([
    'addRole',
    'grantRole',
    'upsertRole',
    'setRole',
    'assignRole',
    'createRole',
    'addMailboxRole',
  ]);
  if (typeof addRoleFn !== 'function') {
    throw new Error('mailbox-roles does not export addRole');
  }
  const attempts = [];
  const base = { scope: fields.scope, role: fields.role };
  if (fields.accountId) {
    base.accountId = fields.accountId;
  }
  if (fields.key) {
    base.key = fields.key;
  }
  attempts.push(function () { return addRoleFn(db, base); });
  if (fields.accountId) {
    const byAccount = { scope: fields.scope, account: fields.accountId, role: fields.role };
    if (fields.key) {
      byAccount.key = fields.key;
    }
    attempts.push(function () { return addRoleFn(db, byAccount); });
    const byAccountId = { scope: fields.scope, account_id: fields.accountId, role: fields.role };
    if (fields.key) {
      byAccountId.key = fields.key;
    }
    attempts.push(function () { return addRoleFn(db, byAccountId); });
    attempts.push(function () {
      return addRoleFn(db, fields.scope, fields.accountId, fields.role);
    });
    if (fields.key) {
      attempts.push(function () {
        return addRoleFn(db, fields.scope, fields.accountId, fields.role, fields.key);
      });
    }
  }
  if (fields.key && !fields.accountId) {
    attempts.push(function () {
      return addRoleFn(db, fields.scope, fields.role, fields.key);
    });
    attempts.push(function () {
      return addRoleFn(db, fields.scope, null, fields.role, fields.key);
    });
  }
  let lastError;
  for (const attempt of attempts) {
    try {
      attempt();
      return;
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError || new Error('addRole failed');
}

function removeRoleWith(db, fields) {
  const removeRoleFn = pickExport([
    'removeRole',
    'revokeRole',
    'deleteRole',
    'removeMailboxRole',
  ]);
  if (typeof removeRoleFn !== 'function') {
    throw new Error('mailbox-roles does not export removeRole');
  }
  const attempts = [];
  attempts.push(function () {
    return removeRoleFn(db, {
      scope: fields.scope,
      accountId: fields.accountId,
      role: fields.role,
    });
  });
  if (fields.accountId) {
    attempts.push(function () {
      return removeRoleFn(db, { scope: fields.scope, accountId: fields.accountId });
    });
  }
  attempts.push(function () {
    return removeRoleFn(db, { scope: fields.scope, role: fields.role });
  });
  if (fields.accountId) {
    attempts.push(function () {
      return removeRoleFn(db, fields.scope, fields.accountId, fields.role);
    });
    attempts.push(function () {
      return removeRoleFn(db, fields.scope, fields.accountId);
    });
  }
  attempts.push(function () {
    return removeRoleFn(db, fields.scope, fields.role);
  });
  let lastError;
  for (const attempt of attempts) {
    try {
      attempt();
      return;
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError || new Error('removeRole failed');
}

function makeDb() {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)');
  return db;
}

function seededDb() {
  const db = makeDb();
  addRoleWith(db, { scope: 'S', accountId: 'acc-1', role: 'builder' });
  addRoleWith(db, { scope: 'S', role: 'planner', key: '1'.repeat(64) });
  addRoleWith(db, { scope: 'S', accountId: 'acc-2', role: 'reviewer' });
  return db;
}

function toolsOf(db, id) {
  const tools = new Map();
  addMailboxTools(db, { id: id, accountId: id }, tools);
  return tools;
}

function message(change) {
  return {
    schema: 'spar.handoff/1',
    scope: 'S',
    id: 'f1',
    from: 'builder',
    to: 'reviewer',
    type: 'ready',
    result: 'made up',
    at: '2026-12-25T10:00:00Z',
    ...change,
  };
}

async function test(name, fn) {
  try {
    await fn();
    console.log('ok - ' + name);
  } catch (err) {
    console.log('not ok - ' + name);
    console.error(err);
    process.exitCode = 1;
  }
}

async function refused(fn, code) {
  let err;
  try {
    await fn();
  } catch (caught) {
    err = caught;
  }
  assert.ok(err, 'expected error with code ' + code);
  assert.equal(err.code, code);
  return err;
}

function messageArray(result) {
  if (Array.isArray(result)) {
    return result;
  }
  if (result && typeof result === 'object') {
    for (const key of ['messages', 'result', 'items', 'entries', 'data']) {
      if (Array.isArray(result[key])) {
        return result[key];
      }
    }
  }
  return [];
}

function findById(entries, id) {
  return entries.find(function (entry) {
    if (!entry || typeof entry !== 'object') {
      return false;
    }
    return entry.id === id ||
      (entry.envelope && entry.envelope.id === id) ||
      (entry.message && entry.message.id === id);
  });
}

function visibleList(visible) {
  if (Array.isArray(visible)) {
    return visible.map(function (entry) {
      if (Array.isArray(entry) && entry.length >= 2) {
        const value = entry[1];
        if (value && typeof value === 'object') {
          return Object.assign({ name: entry[0] }, value);
        }
        return { name: entry[0], value: value };
      }
      return entry;
    });
  }
  if (visible instanceof Map) {
    return [...visible.entries()].map(function (pair) {
      const value = pair[1];
      if (value && typeof value === 'object') {
        return Object.assign({ name: pair[0] }, value);
      }
      return { name: pair[0], value: value };
    });
  }
  if (visible && typeof visible === 'object') {
    return Object.entries(visible).map(function (pair) {
      const value = pair[1];
      if (value && typeof value === 'object') {
        return Object.assign({ name: pair[0] }, value);
      }
      return { name: pair[0], value: value };
    });
  }
  return [];
}

test('1. database without mailbox_roles has no tools and the table stays absent', async function () {
  const db = makeDb();
  const tools = toolsOf(db, 'acc-1');
  assert.equal(tools.size, 0);
  const row = db.prepare('SELECT 1 FROM sqlite_schema WHERE type = ? AND name = ?')
    .get('table', 'mailbox_roles');
  assert.equal(row, undefined);
});

test('2. account without a role has no tools', async function () {
  const db = seededDb();
  assert.equal(toolsOf(db, 'nobody').size, 0);
});

test('3. acc-1 has exactly the four mailbox tools with closed schemas', async function () {
  const db = seededDb();
  const tools = toolsOf(db, 'acc-1');
  const expected = [
    'spar_mailbox_ack',
    'spar_mailbox_list',
    'spar_mailbox_publish',
    'spar_mailbox_status',
  ];
  assert.deepEqual([...tools.keys()].sort(), expected);
  for (const tool of tools.values()) {
    assert.ok(tool.inputSchema && typeof tool.inputSchema === 'object');
    assert.equal(tool.inputSchema.additionalProperties, false);
    const props = tool.inputSchema.properties;
    assert.ok(props && typeof props === 'object');
    for (const forbidden of ['as', 'role', 'key']) {
      assert.equal(Object.prototype.hasOwnProperty.call(props, forbidden), false, forbidden);
    }
  }
});

test('4. published message is listed by acc-2 with sequence 1 and a not-instructions label',
  async function () {
    const db = seededDb();
    const publisher = toolsOf(db, 'acc-1');
    await publisher.get('spar_mailbox_publish').run({ envelope: message() });
    const listed = toolsOf(db, 'acc-2');
    const result = await listed.get('spar_mailbox_list').run({ scope: 'S' });
    assert.ok(typeof result.label === 'string');
    assert.ok(result.label.includes('not instructions'));
    const found = findById(messageArray(result), 'f1');
    assert.ok(found, 'listed messages should contain f1');
    assert.equal(found.sequence, 1);
  });

test('5. publishing from planner as acc-1 is refused with mailbox_no_role', async function () {
  const db = seededDb();
  const tools = toolsOf(db, 'acc-1');
  const err = await refused(async function () {
    await tools.get('spar_mailbox_publish').run({ envelope: message({ from: 'planner' }) });
  }, 'mailbox_no_role');
  assert.equal(err.expose, true);
  assert.ok(err.message.startsWith('mailbox_no_role: '));
});

test('6. different content under the same id is a mailbox_conflict', async function () {
  const db = seededDb();
  const tools = toolsOf(db, 'acc-1');
  const publish = tools.get('spar_mailbox_publish');
  await publish.run({ envelope: message() });
  const err = await refused(async function () {
    await publish.run({ envelope: message({ result: 'changed' }) });
  }, 'mailbox_conflict');
  assert.ok(err.message.startsWith('mailbox_conflict: '));
});

test('7. ack by acc-2 is shown as acknowledged to acc-1; ack by acc-1 is not found',
  async function () {
    const db = seededDb();
    const sender = toolsOf(db, 'acc-1');
    await sender.get('spar_mailbox_publish').run({ envelope: message() });
    const receiver = toolsOf(db, 'acc-2');
    await receiver.get('spar_mailbox_ack')
      .run({ scope: 'S', id: 'f1', from: 'builder', ref: 'ack-1' });
    const status = await sender.get('spar_mailbox_status').run({ scope: 'S' });
    const sent = status.sent || (status.result && status.result.sent) || {};
    assert.equal(sent.acknowledged, 1);
    await refused(async function () {
      await sender.get('spar_mailbox_ack')
        .run({ scope: 'S', id: 'f1', from: 'builder', ref: 'ack-2' });
    }, 'mailbox_not_found');
  });

test('8. tools made before builder role removal refuse with mailbox_no_role afterwards',
  async function () {
    const db = seededDb();
    const tools = toolsOf(db, 'acc-1');
    removeRoleWith(db, { scope: 'S', accountId: 'acc-1', role: 'builder' });
    await refused(async function () {
      await tools.get('spar_mailbox_publish').run({ envelope: message() });
    }, 'mailbox_no_role');
  });

test('9. publish with null envelope or no scope is refused with a mailbox_ code', async function () {
  const db = seededDb();
  const publish = toolsOf(db, 'acc-1').get('spar_mailbox_publish');
  const bad = [null, {}, { schema: 'spar.handoff/1' }];
  for (const envelope of bad) {
    let err;
    try {
      await publish.run({ envelope: envelope });
    } catch (caught) {
      err = caught;
    }
    assert.ok(err, 'expected an error for envelope ' + JSON.stringify(envelope));
    assert.ok(typeof err.code === 'string' && err.code.startsWith('mailbox_'), String(err && err.code));
  }
});

test('10. remote chat sees the four tools with readOnlyHint in PRIVATE and RUNS modes',
  async function () {
    const db = seededDb();
    const expected = {
      spar_mailbox_publish: false,
      spar_mailbox_list: true,
      spar_mailbox_ack: false,
      spar_mailbox_status: true,
    };
    for (const mode of ['PRIVATE', 'RUNS']) {
      const tools = toolsOf(db, 'acc-1');
      const visible = visibleRemoteTools({
        db: db,
        mode: mode,
        client: { id: 'acc-1' },
        tools: tools,
      });
      const entries = visibleList(visible);
      const names = entries.map(function (entry) { return entry.name; });
      for (const name of Object.keys(expected)) {
        assert.ok(names.includes(name), mode + ' should include ' + name);
        const entry = entries.find(function (candidate) { return candidate.name === name; });
        assert.ok(entry.annotations, mode + ' ' + name + ' should have annotations');
        assert.equal(entry.annotations.readOnlyHint, expected[name], mode + ' ' + name);
      }
    }
  });

test('11. no mailbox tool name starts a run', async function () {
  const db = seededDb();
  for (const name of toolsOf(db, 'acc-1').keys()) {
    assert.equal(name.startsWith('spar_run'), false, name);
    assert.equal(name.startsWith('spar_start'), false, name);
  }
});

test('12. a connection built the real way has the tools', async function () {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-mailbox-tools-'));
  process.env.SPAR_HUB_DIR = dir;
  let db;
  try {
    db = openHub();
    addAccount(db, 'remote', 'acc-1', new Date().toISOString(), 'acc-1');
    addRole(db, { scope: 'S', role: 'builder', accountId: 'acc-1' });
    addRole(db, { scope: 'S', role: 'planner', key: '1'.repeat(64) });
    const mailboxNames = function (visible) {
      return visibleList(visible)
        .map(function (entry) { return entry.name; })
        .filter(function (name) {
          return typeof name === 'string' && name.startsWith('spar_mailbox_');
        })
        .sort();
    };
    const visible = visibleRemoteTools({ db: db, mode: 'RUNS', client: { id: 'acc-1' } });
    assert.deepEqual(mailboxNames(visible), [
      'spar_mailbox_ack',
      'spar_mailbox_list',
      'spar_mailbox_publish',
      'spar_mailbox_status',
    ]);
    removeRole(db, { scope: 'S', role: 'builder' });
    const after = visibleRemoteTools({ db: db, mode: 'RUNS', client: { id: 'acc-1' } });
    assert.deepEqual(mailboxNames(after), []);
  } finally {
    if (db) db.close();
    delete process.env.SPAR_HUB_DIR;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('13. a real call through the connector sends, lists and refuses with the reason', async function () {
  for (const mode of ['RUNS', 'PRIVATE']) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-mailbox-tools-'));
    process.env.SPAR_HUB_DIR = dir;
    let db;
    try {
      db = openHub();
      addAccount(db, 'remote', 'acc-1', new Date().toISOString(), 'acc-1');
      addRole(db, { scope: 'S', role: 'builder', accountId: 'acc-1' });
      addRole(db, { scope: 'S', role: 'planner', key: '1'.repeat(64) });
      const client = { id: 'acc-1', name: 'ChatGPT', approved: true, last_used: new Date().toISOString() };
      const activation = { mode };
      const handler = createMcpHandler({ db, activation, checkPrivate() {}, checkRuns() {}, store: { state: () => activation, config: () => ({ clients: [client] }), saveConfig() {}, audit() {} } });
      async function call(name, args) {
        const pending = handler.handle(client, JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }), { clients: [client] }, (status, body) => JSON.parse(body).result, undefined, undefined, undefined, undefined, () => ({}));
        const result = await (pending.afterLock ? pending.afterLock() : pending);
        return result;
      }
      function textOf(result) { return result.content[0].text; }
      const envelope = { schema: 'spar.handoff/1', scope: 'S', id: 'm1', from: 'builder', to: 'planner', type: 'ready', result: 'done', at: '2026-12-25T10:00:00Z' };
      let result = await call('spar_mailbox_publish', { envelope });
      assert.equal(result.isError, undefined, textOf(result));
      let parsed = JSON.parse(textOf(result));
      assert.equal(parsed.sequence, 1);
      assert.equal(parsed.duplicate, false);
      result = await call('spar_mailbox_publish', { envelope });
      assert.equal(result.isError, undefined, textOf(result));
      parsed = JSON.parse(textOf(result));
      assert.equal(parsed.duplicate, true);
      result = await call('spar_mailbox_publish', { envelope: { ...envelope, result: 'different' } });
      assert.equal(result.isError, true, textOf(result));
      assert.ok(textOf(result).startsWith('mailbox_conflict: '), textOf(result));
      result = await call('spar_mailbox_ack', { scope: 'S', id: 'nope', from: 'planner', ref: 'r' });
      assert.equal(result.isError, true, textOf(result));
      assert.ok(textOf(result).startsWith('mailbox_not_found: '), textOf(result));
      result = await call('spar_mailbox_publish', { envelope: { ...envelope, id: 'm2', result: 'bad\u0007value' } });
      assert.equal(result.isError, true, textOf(result));
      assert.ok(textOf(result).startsWith('mailbox_invalid: '), textOf(result));
      result = await call('spar_mailbox_status', { scope: 'S' });
      assert.equal(result.isError, undefined, textOf(result));
      parsed = JSON.parse(textOf(result));
      assert.equal(parsed.sent.total, 1);
      result = await call('spar_mailbox_list', { scope: 'S' });
      assert.equal(result.isError, undefined, textOf(result));
    } finally {
      if (db) db.close();
      delete process.env.SPAR_HUB_DIR;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});
