'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { crc32, deflateRawSync } = require('node:zlib');
const { autocapture, captureTick } = require('../lib/hub/autocapture');
const { addAccount, openHub } = require('../lib/hub/store');
const { importCanonical } = require('../lib/hub/import');
const { runHub } = require('../lib/hub/cli');
const { runOwner } = require('../lib/hub/run-owner');
const { captureExports, captureStatus, inboxPath } = require('../lib/hub/export-inbox');
const { instructions, initialize, historyScope, saveEveryReply, chatsProject, chatsId } = require('../lib/hub/runs');
const { createTools } = require('../lib/hub/mcp-tools');
const { messageView } = require('../lib/hub/continuity');
const { callTool } = require('../lib/hub/mcp');

function buildZip(files) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const item of files) {
    const filename = Buffer.from(item.name);
    const clear = Buffer.isBuffer(item.data) ? item.data : Buffer.from(typeof item.data === 'string' ? item.data : JSON.stringify(item.data));
    const method = item.method ?? 8;
    const bytes = method === 0 ? clear : deflateRawSync(clear);
    const flags = item.dataDescriptor ? 0x0008 : 0;
    const sum = crc32(clear);
    const claimedSize = item.claimedSize ?? clear.length;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(item.dataDescriptor ? 0 : sum, 14);
    local.writeUInt32LE(item.dataDescriptor ? 0 : bytes.length, 18);
    local.writeUInt32LE(item.dataDescriptor ? 0 : claimedSize, 22);
    local.writeUInt16LE(filename.length, 26);

    const descriptor = item.dataDescriptor ? Buffer.alloc(16) : Buffer.alloc(0);
    if (item.dataDescriptor) {
      descriptor.writeUInt32LE(0x08074b50, 0);
      descriptor.writeUInt32LE(sum, 4);
      descriptor.writeUInt32LE(bytes.length, 8);
      descriptor.writeUInt32LE(claimedSize, 12);
    }

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(sum, 16);
    central.writeUInt32LE(bytes.length, 20);
    central.writeUInt32LE(claimedSize, 24);
    central.writeUInt16LE(filename.length, 28);
    central.writeUInt32LE(offset, 42);

    locals.push(local, filename, bytes, descriptor);
    centrals.push(central, filename);
    offset += local.length + filename.length + bytes.length + descriptor.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

function zip(name, json, claimedSize) {
  return buildZip([{ name, data: json, claimedSize }]);
}

// Writes a sparse ZIP file larger than 512 MiB without allocating 512 MiB in memory.
function writeSparseLargeZip(target, dummySize, jsonName, jsonData) {
  const dummyName = Buffer.from('attachments/video:clip\\01.bin');
  const dummyLocal = Buffer.alloc(30);
  dummyLocal.writeUInt32LE(0x04034b50, 0);
  dummyLocal.writeUInt16LE(20, 4);
  dummyLocal.writeUInt16LE(0, 8); // stored
  dummyLocal.writeUInt32LE(0, 14);
  dummyLocal.writeUInt32LE(dummySize, 18);
  dummyLocal.writeUInt32LE(dummySize, 22);
  dummyLocal.writeUInt16LE(dummyName.length, 26);

  const jsonFilename = Buffer.from(jsonName);
  const clear = Buffer.from(JSON.stringify(jsonData));
  const compressed = deflateRawSync(clear);
  const jsonOffset = dummyLocal.length + dummyName.length + dummySize;

  const jsonLocal = Buffer.alloc(30);
  jsonLocal.writeUInt32LE(0x04034b50, 0);
  jsonLocal.writeUInt16LE(20, 4);
  jsonLocal.writeUInt16LE(8, 8);
  jsonLocal.writeUInt32LE(crc32(clear), 14);
  jsonLocal.writeUInt32LE(compressed.length, 18);
  jsonLocal.writeUInt32LE(clear.length, 22);
  jsonLocal.writeUInt16LE(jsonFilename.length, 26);

  const cd1 = Buffer.alloc(46);
  cd1.writeUInt32LE(0x02014b50, 0);
  cd1.writeUInt16LE(20, 4);
  cd1.writeUInt16LE(20, 6);
  cd1.writeUInt16LE(0, 10);
  cd1.writeUInt32LE(dummySize, 20);
  cd1.writeUInt32LE(dummySize, 24);
  cd1.writeUInt16LE(dummyName.length, 28);
  cd1.writeUInt32LE(0, 42);

  const cd2 = Buffer.alloc(46);
  cd2.writeUInt32LE(0x02014b50, 0);
  cd2.writeUInt16LE(20, 4);
  cd2.writeUInt16LE(20, 6);
  cd2.writeUInt16LE(8, 10);
  cd2.writeUInt32LE(crc32(clear), 16);
  cd2.writeUInt32LE(compressed.length, 20);
  cd2.writeUInt32LE(clear.length, 24);
  cd2.writeUInt16LE(jsonFilename.length, 28);
  cd2.writeUInt32LE(jsonOffset, 42);

  const cd = Buffer.concat([cd1, dummyName, cd2, jsonFilename]);
  const cdOffset = jsonOffset + jsonLocal.length + jsonFilename.length + compressed.length;
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(2, 8);
  end.writeUInt16LE(2, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(cdOffset, 16);

  const fd = fs.openSync(target, 'w', 0o600);
  try {
    const head = Buffer.concat([dummyLocal, dummyName]);
    fs.writeSync(fd, head, 0, head.length, 0);
    const tail = Buffer.concat([jsonLocal, jsonFilename, compressed, cd, end]);
    fs.writeSync(fd, tail, 0, tail.length, jsonOffset);
  } finally { fs.closeSync(fd); }
}

function ageDrop(target, seconds = 180) {
  const past = new Date(Date.now() - seconds * 1000);
  const stat = fs.lstatSync(target);
  if (stat.isDirectory()) {
    for (const entry of fs.readdirSync(target)) ageDrop(path.join(target, entry), seconds);
  }
  fs.utimesSync(target, past, past);
}

module.exports = function testChatCapture(ok = console.log) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-chat-capture-'));
  const vars = { HOME: root, USERPROFILE: root, SPAR_HUB_DIR: path.join(root, 'hub') };
  const previous = Object.fromEntries(Object.keys(vars).map(key => [key, process.env[key]]));
  Object.assign(process.env, vars);
  let db;
  const chmodRestore = [];
  try {
    const cliHome = path.join(root, 'cli-home');
    fs.mkdirSync(cliHome, { mode: 0o700 });
    const sqliteArgs = process.execArgv.filter(arg => arg === '--experimental-sqlite');
    const cliEnv = { ...process.env, HOME: cliHome, USERPROFILE: cliHome, SPAR_HUB_DIR: path.join(cliHome, 'hub') };
    const cli = (...args) => spawnSync(process.execPath, [...sqliteArgs, path.join(__dirname, '../bin/spar.js'), ...args], {
      env: cliEnv, encoding: 'utf8'
    });
    const help = cli('--help');
    assert.equal(help.status, 0, help.stderr || help.stdout);
    assert.match(help.stderr + help.stdout, /spar history capture exports \[--prepare-only\]/);
    const badArgs = cli('history', 'capture', 'exports', 'extra');
    assert.equal(badArgs.status, 2);
    assert.match(badArgs.stderr + badArgs.stdout, /Usage: spar history capture exports \[--prepare-only\]/);
    const account = cli('account', 'add', 'claude', 'Cedar');
    assert.equal(account.status, 0, account.stderr || account.stdout);
    const capture = (expected, ...flags) => {
      const result = cli('history', 'capture', 'exports', ...flags);
      assert.equal(result.status, expected, result.stderr || result.stdout);
      assert.equal(result.stdout, JSON.stringify({ status: expected ? 'failed' : 'completed' }) + '\n');
      assert.doesNotMatch(result.stderr, /Water the cedar|Cedar care/);
    };
    const cliInbox = path.join(cliHome, '.spar', 'inbox', 'Cedar');
    assert.ok(!fs.existsSync(cliInbox));
    capture(0, '--prepare-only');
    assert.equal(fs.readFileSync(path.join(cliInbox, '.account'), 'utf8'), JSON.parse(account.stdout).id);
    assert.ok(!fs.existsSync(path.join(cliInbox, 'done')));
    const cliDrop = path.join(cliInbox, 'cedar.zip');
    fs.writeFileSync(cliDrop, zip('conversations.json', [{
      uuid: 'cedar-chat', name: 'Cedar care',
      chat_messages: [{ uuid: 'cedar-message', sender: 'human', text: 'Water the cedar.' }]
    }]));
    capture(0, '--prepare-only');
    assert.ok(fs.existsSync(cliDrop));
    assert.ok(!fs.existsSync(path.join(cliInbox, 'done')));
    const plainAccount = cli('account', 'add', 'claude', 'Maple');
    assert.equal(plainAccount.status, 0, plainAccount.stderr || plainAccount.stdout);
    const plainInbox = path.join(cliHome, '.spar', 'inbox', 'Maple');
    assert.ok(!fs.existsSync(plainInbox));
    capture(0);
    assert.equal(fs.readFileSync(path.join(plainInbox, '.account'), 'utf8'), JSON.parse(plainAccount.stdout).id);
    assert.ok(fs.existsSync(cliDrop));
    capture(0);
    assert.ok(fs.existsSync(path.join(cliInbox, 'done', 'cedar.zip')));
    const cliDb = openHub(cliEnv.SPAR_HUB_DIR);
    try {
      assert.equal(cliDb.prepare("SELECT content FROM messages WHERE native_id = 'cedar-message'").get().content,
        'Water the cedar.');
      cliDb.exec(`CREATE TRIGGER reject_drop_scan BEFORE INSERT ON export_inbox_state
        BEGIN SELECT RAISE(ABORT, 'Fixture scan failure'); END`);
    } finally { cliDb.close(); }
    fs.copyFileSync(path.join(cliInbox, 'done', 'cedar.zip'), cliDrop);
    capture(1);
    ok('exports CLI claims inboxes and imports stable drops with private status output');

    db = openHub();
    const accountId = addAccount(db, 'claude', 'Claude A');
    const workId = addAccount(db, 'claude', 'Claude B');
    const chatgptId = addAccount(db, 'chatgpt', 'ChatGPT A');
    const tick = () => {
      let captures = 0;
      assert.equal(captureTick(args => { assert.equal(args[1], 'capture'); captures++; return 0; }), 0);
      assert.equal(captures, 3);
    };
    assert.match(captureStatus(db).find(account => account.label === 'Claude A').not_imported_reason, /folder missing/);
    assert.ok(!fs.existsSync(path.join(root, '.spar', 'inbox')));
    tick();
    const inbox = label => path.join(root, '.spar', 'inbox', label);
    const claude = inbox('Claude A');
    if (process.platform !== 'win32') assert.equal(fs.statSync(claude).mode & 0o777, 0o700);

    // 1. Existing canonical import extension, branches, malformed/unsafe ZIPs, and done/ collision.
    const legacy = path.join(root, 'first.jsonl');
    fs.writeFileSync(legacy, [
      { type: 'account', id: 'previous-account', label: 'Claude A', provider: 'claude' },
      { type: 'conversation', id: 'previous-chat', title: 'Garden notes' },
      { type: 'segment', id: 'previous-segment', conversation_id: 'previous-chat', provider_account_id: 'previous-account',
        native_id: 'garden', current_leaf_native_id: 'old' },
      { type: 'message', id: 'previous-message', segment_id: 'previous-segment', native_id: 'old',
        position: 0, role: 'user', content: 'Plan the garden.' }
    ].map(record => JSON.stringify(record)).join('\n'));
    assert.equal(importCanonical(db, legacy).status, 'completed');
    const chat = {
      uuid: 'garden', name: 'Garden notes', current_leaf_message_uuid: 'active',
      chat_messages: [
        { uuid: 'old', sender: 'human', text: 'Plan the garden.' },
        { uuid: 'branch', sender: 'assistant', parent_message_uuid: 'old', text: 'Plant tulips.' },
        { uuid: 'active', sender: 'assistant', parent_message_uuid: 'old', content: [{ type: 'text', text: 'Plant daisies.' }] }
      ]
    };
    fs.writeFileSync(path.join(claude, 'refresh.zip'), zip('wrapped/conversations.json', [chat]));
    fs.writeFileSync(path.join(claude, 'broken.zip'), 'bad data');
    const corrupt = path.join(claude, 'corrupt-folder');
    fs.mkdirSync(corrupt);
    fs.writeFileSync(path.join(corrupt, 'conversations.json'),
      JSON.stringify([{ ...chat, uuid: 'corrupt' }]) + 'trailing data');
    fs.writeFileSync(path.join(claude, 'traversal.zip'), zip('../conversations.json', [chat]));
    fs.writeFileSync(path.join(claude, 'oversize.zip'), zip('conversations.json', [chat], 129 * 1024 * 1024));
    fs.writeFileSync(path.join(claude, 'bad-inflate.zip'), zip('conversations.json', [chat], 1));
    const work = path.join(inbox('Claude B'), 'first');
    fs.mkdirSync(work);
    fs.writeFileSync(path.join(work, 'conversations.json'), JSON.stringify([chat]));
    const gpt = {
      id: 'garden', title: 'Garden', current_node: 'replyNode', mapping: {
        root: { message: null },
        questionNode: { parent: 'root', message: { id: 'question', author: { role: 'user' }, content: { parts: ['Grow herbs.'] } } },
        alternateNode: { parent: 'questionNode', message: { id: 'alternate', author: { role: 'assistant' }, content: { parts: ['Basil.'] } } },
        replyNode: { parent: 'questionNode', message: { id: 'reply', author: { role: 'assistant' }, content: { parts: ['Sage.'] } } }
      }
    };
    fs.writeFileSync(path.join(inbox('ChatGPT A'), 'first.zip'), zip('conversations-001.json', [gpt]));

    // Fresh drops wait until unchanged across two ticks.
    tick();
    assert.ok(fs.existsSync(path.join(claude, 'refresh.zip')));
    assert.ok(!fs.existsSync(path.join(claude, 'done', 'refresh.zip')));
    tick();
    assert.ok(fs.existsSync(path.join(claude, 'done', 'refresh.zip')));
    assert.ok(fs.existsSync(path.join(inbox('Claude B'), 'done', 'first')));
    for (const [file, reason] of [
      ['broken.zip', /Invalid.*ZIP/], ['traversal.zip', /Unsafe path/],
      ['oversize.zip', /size limit/], ['bad-inflate.zip', /Invalid.*ZIP/], ['corrupt-folder', /Invalid conversation JSON/]
    ]) {
      assert.ok(fs.existsSync(path.join(claude, 'failed', file)));
      assert.match(fs.readFileSync(path.join(claude, 'failed', file + '.reason.txt'), 'utf8'), reason);
    }
    assert.equal(db.prepare("SELECT id FROM conversation_segments WHERE native_id = 'corrupt'").get(), undefined);
    const getSegment = (account, nativeId = 'garden') => db.prepare(
      'SELECT * FROM conversation_segments WHERE provider_account_id = ? AND native_id = ?'
    ).get(account, nativeId);
    const messages = segment => db.prepare('SELECT native_id, parent_native_id FROM messages WHERE segment_id = ? ORDER BY position')
      .all(segment.id).map(row => [row.native_id, row.parent_native_id]);
    const active = (segment, expectBranches = true) => {
      const view = messageView(db, segment.conversation_id, segment.id, 'active');
      assert.equal(view.metadata.has_branches, expectBranches);
      assert.equal(view.metadata.active_path_unavailable, false);
      return db.prepare(view.sql + ' ORDER BY active.position').all(...view.params)
        .map(row => Buffer.from(row.content).toString());
    };
    const segment = getSegment(accountId);
    assert.equal(segment.conversation_id, db.prepare("SELECT local_id FROM import_keys WHERE type = 'conversation' AND source_id = 'previous-chat'").get().local_id);
    assert.deepEqual(messages(segment), [['old', null], ['branch', 'old'], ['active', 'old']]);
    assert.deepEqual(active(segment), ['Plan the garden.', 'Plant daisies.']);
    assert.notEqual(getSegment(workId).id, segment.id);
    assert.deepEqual(active(getSegment(chatgptId)), ['Grow herbs.', 'Sage.']);
    const receipt = (account = accountId) => db.prepare("SELECT counts, problems FROM import_runs WHERE format = ? AND status = 'completed' ORDER BY rowid DESC LIMIT 1")
      .get('export:' + account);
    assert.equal(JSON.parse(receipt().counts).message, 2);

    // Second drop with the same name exercises the UUID fallback in done/ without overwriting the original.
    const firstDoneBytes = fs.readFileSync(path.join(claude, 'done', 'refresh.zip'));
    const secondZipBytes = zip('conversations.json', [chat]);
    assert.ok(!firstDoneBytes.equals(secondZipBytes));
    fs.writeFileSync(path.join(claude, 'refresh.zip'), secondZipBytes);
    tick();
    tick();
    assert.equal(JSON.parse(receipt().counts).message, 0);
    assert.deepEqual(messages(segment), [['old', null], ['branch', 'old'], ['active', 'old']]);
    const doneFiles = fs.readdirSync(path.join(claude, 'done'));
    assert.equal(doneFiles.length, 2);
    assert.ok(fs.readFileSync(path.join(claude, 'done', 'refresh.zip')).equals(firstDoneBytes));
    const fallbackZip = doneFiles.find(name => name !== 'refresh.zip');
    assert.match(fallbackZip, /^[0-9a-f-]{36}\.zip$/);
    assert.ok(fs.readFileSync(path.join(claude, 'done', fallbackZip)).equals(secondZipBytes));
    ok('export drops extend the earlier canonical import, preserve branches, avoid done/ collisions and isolate provider accounts');
    ok('malformed, traversal and oversized ZIPs are quarantined while the tick keeps importing');

    // 2. H1: in-progress growing drop, Safari .download dir, .crdownload/.part files, and aged drops.
    const growing = path.join(claude, 'growing.zip');
    fs.writeFileSync(growing, 'partial');
    const safariDir = path.join(claude, 'export.zip.download');
    fs.mkdirSync(safariDir);
    fs.writeFileSync(path.join(safariDir, 'conversations.json'), JSON.stringify([chat]));
    ageDrop(safariDir);
    fs.writeFileSync(path.join(claude, 'pending.zip.crdownload'), 'temp');
    fs.writeFileSync(path.join(claude, 'pending.zip.part'), 'temp');
    assert.equal(captureExports(), true);
    assert.ok(fs.existsSync(growing));
    // Rewrite with final valid content before tick 2: size changed, so still waits one more tick.
    const settledChat = { uuid: 'settled', name: 'Settled', chat_messages: [{ uuid: 's1', sender: 'human', text: 'Ready now.' }] };
    fs.writeFileSync(growing, zip('conversations.json', [settledChat]));
    assert.equal(captureExports(), true);
    assert.ok(fs.existsSync(growing));
    assert.equal(getSegment(accountId, 'settled'), undefined);
    // Unchanged on tick 3: now imported and moved to done/.
    assert.equal(captureExports(), true);
    assert.ok(!fs.existsSync(growing));
    assert.ok(fs.existsSync(path.join(claude, 'done', 'growing.zip')));
    assert.ok(getSegment(accountId, 'settled'));
    // In-progress download directories and temp files remain untouched.
    assert.ok(fs.existsSync(safariDir));
    assert.ok(fs.existsSync(path.join(claude, 'pending.zip.crdownload')));
    assert.ok(fs.existsSync(path.join(claude, 'pending.zip.part')));
    // Preserved timestamps do not prove the copy has finished.
    const agedDrop = path.join(claude, 'aged.zip');
    fs.writeFileSync(agedDrop, zip('conversations.json', [{ uuid: 'aged-chat', name: 'Aged', chat_messages: [{ uuid: 'a1', sender: 'human', text: 'Old drop.' }] }]));
    ageDrop(agedDrop);
    assert.equal(captureExports(), true);
    assert.ok(fs.existsSync(agedDrop));
    assert.equal(captureExports(), true);
    assert.ok(fs.existsSync(path.join(claude, 'done', 'aged.zip')));
    assert.ok(getSegment(accountId, 'aged-chat'));
    ok('in-progress growing drops and download folders wait safely even with old modification times');

    const unpacking = path.join(claude, 'unpacking');
    fs.mkdirSync(unpacking);
    fs.writeFileSync(path.join(unpacking, 'conversations.json'), JSON.stringify([{ ...chat, uuid: 'unpacked' }]));
    const partial = path.join(unpacking, 'attachment.part');
    fs.writeFileSync(partial, 'Copy in progress.');
    tick();
    tick();
    assert.ok(fs.existsSync(unpacking));
    assert.equal(getSegment(accountId, 'unpacked'), undefined);
    fs.unlinkSync(partial);
    tick();
    assert.ok(fs.existsSync(unpacking));
    tick();
    assert.ok(getSegment(accountId, 'unpacked'));

    const marker = path.join(claude, '.account');
    const moveAside = /move this folder aside; spar will create a clean inbox/;
    const otherHubDir = path.join(root, 'other-hub');
    process.env.SPAR_HUB_DIR = otherHubDir;
    try {
      const otherHub = openHub();
      try { addAccount(otherHub, 'claude', 'Claude A'); } finally { otherHub.close(); }
      const sharedDrop = path.join(claude, 'shared-label.zip');
      const sharedBytes = zip('conversations.json', [{ ...chat, uuid: 'shared-label' }]);
      fs.writeFileSync(sharedDrop, sharedBytes);
      assert.equal(captureExports(), true);
      assert.equal(captureExports(), true);
      assert.deepEqual(fs.readFileSync(sharedDrop), sharedBytes);
      assert.equal(fs.readFileSync(marker, 'utf8'), accountId);
      const checkHub = openHub();
      try {
        assert.equal(checkHub.prepare('SELECT id FROM conversation_segments').get(), undefined);
        const [blocked] = captureStatus(checkHub);
        assert.match(blocked.not_imported_reason, /marker foreign/);
        assert.match(blocked.not_imported_reason, moveAside);
        assert.equal(blocked.hint, undefined);
      } finally { checkHub.close(); }
      fs.unlinkSync(sharedDrop);
    } finally {
      process.env.SPAR_HUB_DIR = vars.SPAR_HUB_DIR;
    }
    const ownerStatus = () => {
      let status;
      assert.equal(runHub(['hub', 'status'], line => { status = JSON.parse(line); }), 0);
      return status.accounts.find(account => account.label === 'Claude A');
    };
    const refusedDrop = path.join(claude, 'refused-owner.zip');
    const refusedBytes = zip('conversations.json', [{ ...chat, uuid: 'refused-owner' }]);
    fs.writeFileSync(refusedDrop, refusedBytes);
    const checkRefusedOwner = reason => {
      assert.equal(captureExports(), true);
      assert.equal(captureExports(), true);
      assert.equal(getSegment(accountId, 'refused-owner'), undefined);
      assert.deepEqual(fs.readFileSync(refusedDrop), refusedBytes);
      const status = ownerStatus();
      assert.match(status.not_imported_reason, reason);
      assert.match(status.not_imported_reason, moveAside);
      assert.equal(status.hint, undefined);
    };
    for (const [invalid, reason] of [
      ['', /marker empty/],
      ['b62c6d6f-6225-4f6e-8f21-067da1e050e3', /marker foreign/],
      ['corrupt-owner', /marker malformed/],
      [accountId + '\n', /marker malformed/]
    ]) {
      fs.writeFileSync(marker, invalid);
      checkRefusedOwner(reason);
      assert.equal(fs.readFileSync(marker, 'utf8'), invalid);
    }
    fs.writeFileSync(marker, accountId);
    const openSync = fs.openSync;
    for (const code of ['EIO', 'EACCES', 'ENOENT']) {
      fs.openSync = (file, ...args) => {
        if (file === marker) throw Object.assign(new Error('Fixture owner read failure'), { code });
        return openSync(file, ...args);
      };
      try { checkRefusedOwner(new RegExp(code)); }
      finally { fs.openSync = openSync; }
      assert.equal(fs.readFileSync(marker, 'utf8'), accountId);
    }
    const lstatSync = fs.lstatSync;
    for (const code of ['EIO', 'EACCES']) {
      fs.lstatSync = (file, ...args) => {
        if (file === marker) throw Object.assign(new Error('Fixture owner stat failure'), { code });
        return lstatSync(file, ...args);
      };
      try { checkRefusedOwner(new RegExp(code)); }
      finally { fs.lstatSync = lstatSync; }
      assert.equal(fs.readFileSync(marker, 'utf8'), accountId);
    }

    if (process.platform !== 'win32' && process.getuid() !== 0) {
      fs.chmodSync(marker, 0o000);
      try { checkRefusedOwner(/EACCES/); }
      finally { fs.chmodSync(marker, 0o600); }
      assert.equal(fs.readFileSync(marker, 'utf8'), accountId);
    }

    fs.unlinkSync(marker);
    checkRefusedOwner(/marker missing/);
    assert.ok(!fs.existsSync(marker));
    fs.writeFileSync(marker, accountId);

    const temp = path.join(claude, '.account-01234567-89ab-cdef-0123-456789abcdef.tmp');
    fs.linkSync(marker, temp);
    assert.equal(ownerStatus().not_imported_reason, undefined);
    assert.ok(fs.existsSync(temp));
    assert.equal(captureExports({ importDrops: false }), true);
    assert.ok(!fs.existsSync(temp));
    assert.equal(fs.lstatSync(marker).nlink, 1);

    const emptyLabel = 'Cedar Fixture';
    const emptyId = addAccount(db, 'claude', emptyLabel);
    assert.equal(captureExports({ importDrops: false }), true);
    const emptyFolder = inbox(emptyLabel);
    const emptyMarker = path.join(emptyFolder, '.account');
    fs.unlinkSync(emptyMarker);
    const linkSync = fs.linkSync;
    fs.linkSync = (source, target) => {
      if (target === emptyMarker) fs.writeFileSync(emptyMarker, 'another owner', { flag: 'wx' });
      return linkSync(source, target);
    };
    try { assert.equal(captureExports({ importDrops: false }), true); }
    finally { fs.linkSync = linkSync; }
    assert.equal(fs.readFileSync(emptyMarker, 'utf8'), 'another owner');
    assert.deepEqual(fs.readdirSync(emptyFolder), ['.account']);
    fs.unlinkSync(emptyMarker);
    assert.equal(captureExports({ importDrops: false }), true);
    assert.equal(fs.readFileSync(emptyMarker, 'utf8'), emptyId);
    fs.unlinkSync(refusedDrop);
    ok('empty inboxes can be claimed, and missing or invalid markers leave populated inboxes untouched');

    const swappedDrop = path.join(claude, 'swapped.zip');
    const swappedBytes = zip('conversations.json', [{ ...chat, uuid: 'swapped-chat' }]);
    fs.writeFileSync(swappedDrop, swappedBytes);
    const beforeSwap = db.prepare('SELECT count(*) AS n FROM import_runs WHERE source_path = ?').get(swappedDrop).n;
    const aside = path.join(path.dirname(claude), 'aside');
    const replacement = path.join(path.dirname(claude), 'replacement');
    fs.mkdirSync(replacement, { mode: 0o700 });
    if (process.platform === 'win32') require('../lib/players').privateWindowsAcl(replacement, true);
    // Give the replacement the same owner and preserve both copies of the drop.
    fs.linkSync(marker, path.join(replacement, '.account'));
    assert.equal(captureExports(), true);
    const dbPrototype = Object.getPrototypeOf(db);
    const exec = dbPrototype.exec;
    const closeSync = fs.closeSync;
    let converted = false;
    let swapped = false;
    dbPrototype.exec = function (sql) {
      const result = exec.call(this, sql);
      if (sql === 'RELEASE inbox_conversation') converted = true;
      return result;
    };
    fs.closeSync = fd => {
      closeSync(fd);
      // Wait until the scratch file is closed so the rename works on Windows.
      if (converted && !swapped) {
        fs.renameSync(claude, aside);
        fs.renameSync(replacement, claude);
        fs.linkSync(path.join(aside, 'swapped.zip'), swappedDrop);
        swapped = true;
      }
    };
    try { assert.equal(captureExports(), true); }
    finally {
      dbPrototype.exec = exec;
      fs.closeSync = closeSync;
    }
    assert.ok(swapped);
    assert.equal(getSegment(accountId, 'swapped-chat'), undefined);
    assert.equal(db.prepare('SELECT count(*) AS n FROM import_runs WHERE source_path = ?').get(swappedDrop).n, beforeSwap);
    assert.deepEqual(fs.readFileSync(swappedDrop), swappedBytes);
    assert.deepEqual(fs.readFileSync(path.join(aside, 'swapped.zip')), swappedBytes);
    fs.rmSync(claude, { recursive: true });
    fs.renameSync(aside, claude);
    fs.unlinkSync(swappedDrop);
    ok('replacing an inbox before committing rolls back the import and preserves both drops');

    // 3. M1 + M7 + ZIP test gaps: data descriptor, multiple conversations-NNN.json, non-matching weird attachment paths, and >512 MiB sparse ZIP.
    const multiZip = buildZip([
      { name: 'attachments/photo:1.png', data: Buffer.from('img'), method: 0 },
      { name: 'attachments/win\\clip.txt', data: Buffer.from('txt'), method: 0 },
      { name: 'attachments//double.bin', data: Buffer.from('bin'), method: 0 },
      {
        name: 'conversations-000.json',
        dataDescriptor: true,
        data: [{
          id: 'multi-0', title: 'Part Zero', current_node: 'n1', mapping: {
            n1: { message: { id: 'm0', author: { role: 'user' }, content: { parts: ['First split file.'] } } }
          }
        }]
      },
      {
        name: 'conversations-001.json',
        dataDescriptor: true,
        data: [{
          id: 'multi-1', title: 'Part One', current_node: 'n2', mapping: {
            n2: { message: { id: 'm1', author: { role: 'user' }, content: { parts: ['Second split file.'] } } }
          }
        }]
      }
    ]);
    const multiDrop = path.join(inbox('ChatGPT A'), 'multi.zip');
    fs.writeFileSync(multiDrop, multiZip);
    assert.equal(captureExports(), true);
    const largeDrop = path.join(inbox('ChatGPT A'), 'huge.zip');
    writeSparseLargeZip(largeDrop, 520 * 1024 * 1024, 'conversations.json', [{
      id: 'huge-chat', title: 'Large archive chat', current_node: 'h1', mapping: {
        h1: { message: { id: 'hm1', author: { role: 'user' }, content: { parts: ['From a 520 MiB ZIP.'] } } }
      }
    }]);
    assert.ok(fs.statSync(largeDrop).size > 512 * 1024 * 1024);
    assert.equal(captureExports(), true);
    assert.equal(captureExports(), true);
    assert.ok(fs.existsSync(path.join(inbox('ChatGPT A'), 'done', 'multi.zip')));
    assert.ok(fs.existsSync(path.join(inbox('ChatGPT A'), 'done', 'huge.zip')));
    assert.ok(getSegment(chatgptId, 'multi-0'));
    assert.ok(getSegment(chatgptId, 'multi-1'));
    assert.ok(getSegment(chatgptId, 'huge-chat'));
    ok('positioned ZIP reader imports data-descriptor, split conversations, special attachment names and >512 MiB archives');

    // 4. Low: ChatGPT hidden messages filtered while preserving active branch.
    const hiddenChat = {
      id: 'hidden-tree', title: 'Filtered chat', current_node: 'trailingHidden', mapping: {
        root: { message: null },
        sysNode: { parent: 'root', message: { id: 'sys', author: { role: 'system' }, content: { content_type: 'text', parts: ['Secret system prompt'] } } },
        customNode: { parent: 'sysNode', message: { id: 'custom', author: { role: 'user' }, metadata: { is_visually_hidden_from_conversation: true, is_user_system_message: true }, content: { content_type: 'user_editable_context', parts: ['Custom profile'] } } },
        userNode: { parent: 'customNode', message: { id: 'u1', create_time: 100, author: { role: 'user' }, content: { content_type: 'text', parts: ['What grows in shade?'] } } },
        thoughtNode: { parent: 'userNode', message: { id: 'th1', create_time: 101, author: { role: 'assistant' }, content: { content_type: 'thoughts', thoughts: [{ summary: 'Thinking', content: 'Internal chain' }] } } },
        recapNode: { parent: 'thoughtNode', message: { id: 'rc1', create_time: 102, author: { role: 'assistant' }, content: { content_type: 'reasoning_recap', content: 'Thought for 4s' } } },
        toolCallNode: { parent: 'recapNode', message: { id: 'tc1', create_time: 103, author: { role: 'assistant' }, recipient: 'web', content: { content_type: 'text', parts: ['search("shade plants")'] } } },
        toolResultNode: { parent: 'toolCallNode', message: { id: 'tr1', create_time: 104, author: { role: 'tool' }, content: { content_type: 'text', parts: ['Ferns and hostas'] } } },
        replyNode: { parent: 'toolResultNode', message: { id: 'a1', create_time: 105, author: { role: 'assistant' }, recipient: 'all', content: { content_type: 'text', parts: ['Ferns do well in shade.'] } } },
        trailingHidden: { parent: 'replyNode', message: { id: 'mem1', create_time: 106, author: { role: 'assistant' }, metadata: { is_visually_hidden_from_conversation: true }, content: { content_type: 'model_editable_context', parts: ['Remember shade'] } } }
      }
    };
    const hiddenDrop = path.join(inbox('ChatGPT A'), 'hidden.zip');
    fs.writeFileSync(hiddenDrop, zip('conversations.json', [hiddenChat]));
    assert.equal(captureExports(), true);
    assert.equal(captureExports(), true);
    const hiddenSeg = getSegment(chatgptId, 'hidden-tree');
    assert.deepEqual(messages(hiddenSeg), [['u1', null], ['a1', 'u1']]);
    assert.deepEqual(active(hiddenSeg, false), ['What grows in shade?', 'Ferns do well in shade.']);
    ok('ChatGPT system, tool, thoughts and visually hidden messages are filtered without breaking branch parents');

    // 5. M2: oversize conversation and bad conversation are skipped while valid conversations in the same drop import.
    const bigText = 'x'.repeat(16 * 1024 * 1024);
    const oversizeJson = '[' +
      JSON.stringify({ uuid: 'too-big', name: 'Huge', chat_messages: [{ uuid: 'b1', sender: 'human', text: bigText }] }) + ',' +
      JSON.stringify({ uuid: 'dup-msg', name: 'Dup', chat_messages: [{ uuid: 'd1', sender: 'human', text: 'A' }, { uuid: 'd1', sender: 'assistant', text: 'B' }] }) + ',' +
      JSON.stringify({ uuid: 'survivor', name: 'Good chat', chat_messages: [{ uuid: 'ok1', sender: 'human', text: 'Kept safely.' }] }) +
      ']';
    const partialDrop = path.join(claude, 'partial.zip');
    fs.writeFileSync(partialDrop, buildZip([{ name: 'conversations.json', data: Buffer.from(oversizeJson) }]));
    assert.equal(captureExports(), true);
    assert.equal(captureExports(), true);
    assert.ok(fs.existsSync(path.join(claude, 'done', 'partial.zip')));
    assert.equal(getSegment(accountId, 'too-big'), undefined);
    assert.equal(getSegment(accountId, 'dup-msg'), undefined);
    assert.ok(getSegment(accountId, 'survivor'));
    const partialProblems = JSON.parse(receipt().problems);
    assert.equal(partialProblems.length, 2);
    assert.ok(partialProblems.some(p => p.code === 'skipped_conversation' && /size limit/.test(p.message)));
    assert.ok(partialProblems.some(p => p.code === 'skipped_conversation' && /Duplicate native message ID/.test(p.message)));
    ok('oversize and malformed conversations are skipped with recorded problems while valid ones import');

    // 6. M6: export import redacts credentials in both content and raw_json.
    const fakeSecret = 'sk-ExampleExportKey1234567890ABCD';
    const secretChat = {
      uuid: 'secret-chat', name: 'Key check ' + fakeSecret,
      chat_messages: [{
        uuid: 'sec1', sender: 'human',
        text: 'Do not keep ' + fakeSecret,
        extra: { password: 'example-secret-value-42' }
      }]
    };
    const secretDrop = path.join(claude, 'secret.zip');
    fs.writeFileSync(secretDrop, zip('conversations.json', [secretChat]));
    assert.equal(captureExports(), true);
    assert.equal(captureExports(), true);
    const secretSeg = getSegment(accountId, 'secret-chat');
    const secretRow = db.prepare('SELECT content, raw_json FROM messages WHERE segment_id = ?').get(secretSeg.id);
    const secretConv = db.prepare('SELECT title FROM conversations WHERE id = ?').get(secretSeg.conversation_id);
    assert.ok(!secretRow.content.includes(fakeSecret));
    assert.ok(!secretRow.raw_json.includes(fakeSecret));
    assert.ok(!secretRow.raw_json.includes('example-secret-value-42'));
    assert.ok(!secretConv.title.includes(fakeSecret));
    assert.ok(secretRow.content.includes('[redacted]'));
    assert.ok(secretRow.raw_json.includes('[redacted]'));
    ok('export imports redact credentials in titles, message content and raw_json');

    const rejectedDrop = path.join(claude, 'constraint.zip');
    fs.writeFileSync(rejectedDrop, zip('conversations.json', [{ ...chat, uuid: 'constraint', name: 'Rejected garden' }]));
    db.exec(`CREATE TRIGGER reject_fixture BEFORE INSERT ON conversations
      WHEN NEW.title = 'Rejected garden' BEGIN SELECT RAISE(ABORT, 'Fixture constraint'); END`);
    try {
      tick();
      tick();
      assert.ok(fs.existsSync(path.join(claude, 'failed', 'constraint.zip')));
      assert.equal(db.prepare("SELECT status FROM import_runs WHERE source_path = ?").get(rejectedDrop).status, 'failed');
      assert.equal(getSegment(accountId, 'constraint'), undefined);
    } finally {
      db.exec('DROP TRIGGER reject_fixture');
    }

    ok('an export with every conversation rejected does not count as a fresh import');

    // 7. M5: provider account identity pinning and wrong-account drop rejection.
    const alphaChat = { uuid: 'alpha-1', name: 'Alpha', chat_messages: [{ uuid: 'al1', sender: 'human', text: 'From Alpha.' }] };
    const betaChat = { uuid: 'beta-1', name: 'Beta', chat_messages: [{ uuid: 'be1', sender: 'human', text: 'From Beta.' }] };
    const pinDrop = path.join(claude, 'pin-alpha.zip');
    fs.writeFileSync(pinDrop, buildZip([
      { name: 'users.json', data: [{ uuid: 'claude-user-alpha', full_name: 'Ada Sample' }] },
      { name: 'conversations.json', data: [alphaChat] }
    ]));
    assert.equal(captureExports(), true);
    assert.equal(captureExports(), true);
    assert.ok(fs.existsSync(path.join(claude, 'done', 'pin-alpha.zip')));
    assert.ok(getSegment(accountId, 'alpha-1'));

    const wrongDrop = path.join(claude, 'wrong-account.zip');
    fs.writeFileSync(wrongDrop, buildZip([
      { name: 'users.json', data: [{ uuid: 'claude-user-beta', full_name: 'Ben Sample' }] },
      { name: 'conversations.json', data: [betaChat] }
    ]));
    assert.equal(captureExports(), true);
    assert.equal(captureExports(), true);
    assert.ok(fs.existsSync(path.join(claude, 'failed', 'wrong-account.zip')));
    assert.match(fs.readFileSync(path.join(claude, 'failed', 'wrong-account.zip.reason.txt'), 'utf8'), /different provider account/);
    assert.equal(getSegment(accountId, 'beta-1'), undefined);

    // Dropping Alpha's export into unpinned Claude B is also rejected because Alpha is pinned to Claude A.
    const crossDrop = path.join(inbox('Claude B'), 'cross-account.zip');
    fs.writeFileSync(crossDrop, buildZip([
      { name: 'users.json', data: [{ uuid: 'claude-user-alpha' }] },
      { name: 'conversations.json', data: [{ uuid: 'alpha-cross', name: 'Cross', chat_messages: [{ uuid: 'ac1', sender: 'human', text: 'Wrong inbox.' }] }] }
    ]));
    assert.equal(captureExports(), true);
    assert.equal(captureExports(), true);
    assert.ok(fs.existsSync(path.join(inbox('Claude B'), 'failed', 'cross-account.zip')));
    assert.match(fs.readFileSync(path.join(inbox('Claude B'), 'failed', 'cross-account.zip.reason.txt'), 'utf8'), /another hub account/);
    assert.equal(getSegment(workId, 'alpha-cross'), undefined);

    // ChatGPT user.json pinning and mismatch rejection.
    const gptPin = path.join(inbox('ChatGPT A'), 'pin-gpt.zip');
    fs.writeFileSync(gptPin, buildZip([
      { name: 'user.json', data: { id: 'chatgpt-user-one', email: 'ada@example.test' } },
      { name: 'conversations.json', data: [{ id: 'gpt-pin-1', title: 'Pinned', current_node: 'p1', mapping: { p1: { message: { id: 'pm1', author: { role: 'user' }, content: { parts: ['Pinned GPT.'] } } } } }] }
    ]));
    assert.equal(captureExports(), true);
    assert.equal(captureExports(), true);
    assert.ok(getSegment(chatgptId, 'gpt-pin-1'));
    const gptWrong = path.join(inbox('ChatGPT A'), 'wrong-gpt.zip');
    fs.writeFileSync(gptWrong, buildZip([
      { name: 'user.json', data: { id: 'chatgpt-user-two' } },
      { name: 'conversations.json', data: [{ id: 'gpt-wrong-1', title: 'Wrong', current_node: 'w1', mapping: { w1: { message: { id: 'wm1', author: { role: 'user' }, content: { parts: ['Wrong GPT.'] } } } } }] }
    ]));
    assert.equal(captureExports(), true);
    assert.equal(captureExports(), true);
    assert.ok(fs.existsSync(path.join(inbox('ChatGPT A'), 'failed', 'wrong-gpt.zip')));
    assert.equal(getSegment(chatgptId, 'gpt-wrong-1'), undefined);
    ok('provider user IDs are pinned on first import and wrong-account drops are quarantined');

    // 8. M3: persistent EACCES inside folder drop quarantines after N attempts, and rename failure after commit does not re-import.
    if (process.platform !== 'win32' && process.getuid() !== 0) {
      const deniedFolder = path.join(claude, 'denied-folder');
      fs.mkdirSync(deniedFolder);
      const lockedFile = path.join(deniedFolder, 'conversations.json');
      fs.writeFileSync(lockedFile, JSON.stringify([chat]));
      fs.chmodSync(lockedFile, 0o000);
      chmodRestore.push(lockedFile);
      assert.equal(captureExports(), true);
      assert.equal(captureExports(), false);
      assert.ok(fs.existsSync(deniedFolder));
      assert.equal(captureExports(), false);
      assert.ok(fs.existsSync(deniedFolder));
      assert.equal(captureExports(), false);
      assert.ok(!fs.existsSync(deniedFolder));
      const movedDenied = path.join(claude, 'failed', 'denied-folder');
      assert.ok(fs.existsSync(movedDenied));
      chmodRestore.push(path.join(movedDenied, 'conversations.json'));
      assert.match(fs.readFileSync(movedDenied + '.reason.txt', 'utf8'), /EACCES/);
      // Next tick is clean.
      assert.equal(captureExports(), true);
    }

    const runsBefore = db.prepare("SELECT count(*) AS n FROM import_runs WHERE format = ?").get('export:' + accountId).n;
    const stickyDrop = path.join(claude, 'sticky.zip');
    fs.writeFileSync(stickyDrop, zip('conversations.json', [{ uuid: 'sticky-chat', name: 'Sticky', chat_messages: [{ uuid: 'st1', sender: 'human', text: 'Imported once.' }] }]));
    assert.equal(captureExports(), true);
    let moveFailures = 2;
    const flakyMove = (source, directory, reason) => {
      if (moveFailures-- > 0) {
        const err = new Error('Resource busy');
        err.code = 'EBUSY';
        throw err;
      }
      fs.renameSync(source, path.join(directory, path.basename(source)));
    };
    assert.equal(captureExports({ move: flakyMove }), false);
    assert.equal(db.prepare("SELECT count(*) AS n FROM import_runs WHERE format = ?").get('export:' + accountId).n, runsBefore + 1);
    assert.ok(getSegment(accountId, 'sticky-chat'));
    assert.ok(fs.existsSync(stickyDrop));
    assert.equal(captureExports({ move: flakyMove }), false);
    // Still only one import run: no wasted re-conversion or duplicate import_runs row.
    assert.equal(db.prepare("SELECT count(*) AS n FROM import_runs WHERE format = ?").get('export:' + accountId).n, runsBefore + 1);
    assert.equal(captureExports({ move: flakyMove }), true);
    assert.ok(fs.existsSync(path.join(claude, 'done', 'sticky.zip')));
    assert.equal(db.prepare("SELECT count(*) AS n FROM import_runs WHERE format = ?").get('export:' + accountId).n, runsBefore + 1);
    ok('persistent EACCES drops quarantine after retries and post-commit rename failures do not re-import');

    // 9. Low: stale .spar-export-* scratch cleanup (ignoring symlinks).
    const staleScratch = path.join(claude, '.spar-export-a1B2c3');
    fs.mkdirSync(staleScratch, { mode: 0o700 });
    fs.writeFileSync(path.join(staleScratch, 'export.jsonl'), '{}');
    const personal = path.join(claude, '.spar-export-d4E5f6');
    fs.mkdirSync(personal, { mode: 0o700 });
    fs.writeFileSync(path.join(personal, 'notes.txt'), 'Keep these notes.');
    const safeTarget = path.join(root, 'keep-me');
    fs.mkdirSync(safeTarget);
    const scratchLink = path.join(claude, '.spar-export-g7H8i9');
    if (process.platform !== 'win32') fs.symlinkSync(safeTarget, scratchLink);
    assert.equal(captureExports(), true);
    assert.ok(!fs.existsSync(staleScratch));
    assert.ok(fs.existsSync(safeTarget));
    assert.equal(fs.readFileSync(path.join(personal, 'notes.txt'), 'utf8'), 'Keep these notes.');
    if (process.platform !== 'win32') fs.unlinkSync(scratchLink);
    ok('stale .spar-export-* scratch folders are removed on startup without following symlinks');

    // 10. M4: two captureExports processes running concurrently + stale lock recovery.
    if (process.platform !== 'win32') {
      const raceDrop = path.join(claude, 'race.zip');
      fs.writeFileSync(raceDrop, zip('conversations.json', [{ uuid: 'race-chat', name: 'Race', chat_messages: [{ uuid: 'r1', sender: 'human', text: 'Concurrent drop.' }] }]));
      assert.equal(captureExports(), true);
      const failedImports = () => db.prepare("SELECT count(*) AS n FROM import_runs WHERE format = ? AND status = 'failed'")
        .get('export:' + accountId).n;
      const failedBeforeRace = failedImports();
      const go = path.join(root, 'go-race');
      const modulePath = path.join(__dirname, '../lib/hub/export-inbox.js');
      const scriptBody = `const fs=require("fs");const w=new Int32Array(new SharedArrayBuffer(4));` +
        `const end=Date.now()+10000;while(!fs.existsSync(${JSON.stringify(go)})&&Date.now()<end)Atomics.wait(w,0,0,2);` +
        `if(!require(${JSON.stringify(modulePath)}).captureExports()) process.exit(1);`;
      const node = [process.execPath, ...process.execArgv.filter(arg => arg === '--experimental-sqlite')].map(arg => JSON.stringify(arg)).join(' ');
      const shell = `${node} -e '${scriptBody}' & p1=$!; ${node} -e '${scriptBody}' & p2=$!; sleep 0.2; : > ${JSON.stringify(go)}; wait $p1 && wait $p2`;
      const result = spawnSync('/bin/sh', ['-c', shell], { env: process.env, encoding: 'utf8', timeout: 30_000 });
      assert.equal(result.status, 0, result.stderr);
      assert.ok(fs.existsSync(path.join(claude, 'done', 'race.zip')));
      assert.ok(getSegment(accountId, 'race-chat'));
      assert.equal(db.prepare('SELECT count(*) AS n FROM import_runs WHERE source_path = ?').get(raceDrop).n, 1);
      assert.equal(failedImports(), failedBeforeRace);

      // Stale lock with a dead PID is cleared automatically.
      const deadScope = [os.hostname(), process.platform, process.platform === 'linux' ? fs.readlinkSync('/proc/self/ns/pid') : ''].join(' ');
      fs.writeFileSync(path.join(root, '.spar', 'inbox', '.lock'), JSON.stringify({ pid: 999_999_999, scope: deadScope, token: 'dead-token' }), { mode: 0o600 });
      const afterDead = path.join(claude, 'after-dead.zip');
      fs.writeFileSync(afterDead, zip('conversations.json', [{ uuid: 'after-dead', name: 'After Dead', chat_messages: [{ uuid: 'ad1', sender: 'human', text: 'Recovered.' }] }]));
      assert.equal(captureExports(), true);
      assert.ok(!fs.existsSync(path.join(root, '.spar', 'inbox', '.lock')));
      assert.equal(captureExports(), true);
      assert.ok(fs.existsSync(path.join(claude, 'done', 'after-dead.zip')));
      assert.ok(!fs.existsSync(path.join(root, '.spar', 'inbox', '.lock')));
      ok('concurrent captureExports processes serialize on the inbox lock and recover stale locks');
    }

    // 11. macAutocapture with importDrops: false creates inbox folders without importing pending drops.
    if (process.platform !== 'win32') {
      const macOnlyId = addAccount(db, 'claude', 'Claude Mac');
      assert.equal(captureExports({ importDrops: false }), true);
      const pendingBefore = path.join(inbox('Claude Mac'), 'untouched.zip');
      fs.writeFileSync(pendingBefore, zip('conversations.json', [{ uuid: 'mac-skip', name: 'Untouched', chat_messages: [{ uuid: 'ms1', sender: 'human', text: 'Wait for tick.' }] }]));
      assert.equal(captureExports(), true);
      assert.ok(fs.existsSync(pendingBefore));
      addAccount(db, 'claude', 'New Inbox');
      const fakeLaunchctl = (_file, args) => ({ status: args[0] === 'print' ? 113 : 0 });
      const res = autocapture('on', { platform: 'darwin', run: fakeLaunchctl });
      assert.equal(res.enabled, true);
      assert.ok(fs.statSync(inbox('New Inbox')).isDirectory());
      assert.ok(fs.existsSync(pendingBefore));
      assert.equal(getSegment(macOnlyId, 'mac-skip'), undefined);
      assert.equal(captureExports(), true);
      assert.ok(getSegment(macOnlyId, 'mac-skip'));
      ok('macAutocapture prepares inbox folders with importDrops: false without importing drops');
    }

    // 12. H3 + H2: one-time migration turns save-every-reply ON only for existing history-write grants,
    // default OFF for new accounts, spar runs save-every-reply toggles it, and position+content dedupes.
    // Simulate a pre-migration hub that already has connector_permissions and connector_run_leases
    // before connector_save_every_reply existed.
    chatsProject(db);
    db.exec(`
      CREATE TABLE connector_permissions (
        account_id TEXT REFERENCES provider_accounts(id) ON DELETE CASCADE,
        project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
        scope TEXT, PRIMARY KEY(account_id, project_id, scope)
      );
      CREATE TABLE connector_run_settings (key TEXT PRIMARY KEY);
      CREATE TABLE connector_runs (
        id TEXT PRIMARY KEY, account_id TEXT NOT NULL, project_id TEXT NOT NULL,
        plan TEXT NOT NULL, created TEXT NOT NULL, started TEXT, cancel INTEGER NOT NULL DEFAULT 0,
        approved INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE connector_api_players (player TEXT PRIMARY KEY, provider TEXT NOT NULL, cap REAL NOT NULL);
      CREATE TABLE connector_run_leases (
        run_id TEXT NOT NULL, resource TEXT NOT NULL, writer TEXT NOT NULL, heartbeat INTEGER NOT NULL,
        output_at INTEGER, PRIMARY KEY (run_id, resource)
      );
      CREATE TABLE connector_runs_everywhere (
        account_id TEXT PRIMARY KEY REFERENCES provider_accounts(id) ON DELETE CASCADE, enabled INTEGER NOT NULL
      );
    `);
    db.prepare('INSERT INTO connector_permissions VALUES (?, ?, ?)').run(chatgptId, chatsId, historyScope);

    // Migration runs on first initialize(db).
    initialize(db);
    assert.equal(saveEveryReply(db, chatgptId), true);
    assert.equal(saveEveryReply(db, accountId), false);
    const migratedNotice = instructions(db, chatgptId, true, false);
    assert.match(migratedNotice, /After every reply, even if you did not use spar/);
    assert.match(migratedNotice, /not yet confirmed saved \(overlapping messages are safe\)/);
    assert.match(migratedNotice, /Skip temporary or incognito chats/);
    assert.match(migratedNotice, /successful call confirms the whole batch, even when saved is zero/);
    assert.doesNotMatch(migratedNotice, /call spar_run/);

    // A new account granted history write AFTER migration defaults to save-every-reply OFF.
    const freshAccountId = addAccount(db, 'local', 'Fresh Connector');
    assert.doesNotMatch(instructions(db, freshAccountId), /spar_save_conversation/);
    db.prepare('INSERT INTO connector_permissions VALUES (?, ?, ?)').run(freshAccountId, chatsId, historyScope);
    assert.equal(saveEveryReply(db, freshAccountId), false);
    const defaultNotice = instructions(db, freshAccountId, true, false);
    assert.match(defaultNotice, /^After using spar, call spar_save_conversation/);
    assert.match(defaultNotice, /not yet confirmed saved \(overlapping messages are safe\)/);
    assert.match(defaultNotice, /Skip temporary or incognito chats/);
    assert.doesNotMatch(defaultNotice, /After every reply/);

    // CLI toggle spar runs save-every-reply <account> on|off|query.
    assert.equal(runOwner(['save-every-reply', 'Fresh Connector', 'on']), 0);
    assert.equal(saveEveryReply(db, freshAccountId), true);
    assert.match(instructions(db, freshAccountId, true, false), /After every reply, even if you did not use spar/);
    assert.equal(runOwner(['save-every-reply', 'Fresh Connector', 'off']), 0);
    assert.equal(saveEveryReply(db, freshAccountId), false);
    assert.equal(runOwner(['save-every-reply', 'Fresh Connector']), 0);

    // H2 server-side dedupe on (segment, position, role, content hash) when position is given.
    const caller = db.prepare('SELECT * FROM provider_accounts WHERE id = ?').get(chatgptId);
    const tools = createTools(db, caller, { connector: { stops: new Set() } });
    assert.match(tools.get('spar_save_conversation').description, /not yet confirmed saved/);
    const save = (id, position, role, content = id) => {
      const result = callTool(tools, { name: 'spar_save_conversation', arguments: {
        project: chatsId, chat_id: 'app-garden', messages: [{ id, role, content, ...(position === undefined ? {} : { position }) }]
      } });
      assert.ok(!result.isError, JSON.stringify(result));
      return JSON.parse(result.content[0].text);
    };
    assert.equal(save('m2', 1, 'assistant', 'Later reply').saved, 1);
    assert.equal(save('m1', 0, 'user', 'Earlier question').saved, 1);
    assert.equal(save('m2', 1, 'assistant', 'Later reply').saved, 0);
    // Same position, role and content with a different model-invented ID is deduped.
    assert.equal(save('user-0', 0, 'user', 'Earlier question').saved, 0);
    // A reused client ID cannot suppress a distinct edit or a later message.
    assert.equal(save('m1', 0, 'user', 'Edited earlier question').saved, 1);
    assert.equal(save('m1', 2, 'user', 'Another question').saved, 1);
    assert.deepEqual(db.prepare(`SELECT m.content FROM messages m
      JOIN conversation_segments s ON s.id = m.segment_id WHERE s.imported_from = 'spar-app' ORDER BY m.position, m.rowid`)
      .all().map(row => row.content), ['Earlier question', 'Edited earlier question', 'Later reply', 'Another question']);
    assert.equal(save('legacy-message', undefined, 'assistant', 'Older client reply').saved, 1);
    assert.equal(save('legacy-message', undefined, 'assistant', 'Older client reply').saved, 0);
    assert.equal(save('regenerated-id', 3, 'assistant', 'Older client reply').saved, 0);
    ok('save-every-reply migrates existing history-write grants on once, defaults off for new accounts, and dedupes by position and content hash');

    // 13. Status hints (os.homedir(), Windows path, download-then-move text), case/normalization label collisions, and query index.
    addAccount(db, 'claude', 'Maple');
    addAccount(db, 'claude', 'maple');
    addAccount(db, 'chatgpt', 'Cafe\u0301');
    addAccount(db, 'chatgpt', 'Caf\u00e9');
    addAccount(db, 'claude', 'Bad:Name');
    addAccount(db, 'claude', 'CONOUT$.json');
    addAccount(db, 'claude', '.lock');
    addAccount(db, 'claude', 'Long'.repeat(64));
    const label255 = '雪'.repeat(85);
    const label256 = label255 + 'a';
    assert.equal(Buffer.byteLength(label255), 255);
    assert.equal(Buffer.byteLength(label256), 256);
    assert.ok(label256.length < 255);
    addAccount(db, 'claude', label255);
    addAccount(db, 'claude', label256);
    const blockedLabel = 'Birch Fixture';
    addAccount(db, 'claude', blockedLabel);
    const blockedPath = path.join(root, '.spar', 'inbox', blockedLabel);
    fs.writeFileSync(path.join(claude, 'birch-check.zip'),
      zip('conversations.json', [{ ...chat, uuid: 'birch-check' }]));
    const logLines = [];
    const mkdirSync = fs.mkdirSync;
    fs.mkdirSync = (directory, ...args) => {
      if (directory === blockedPath) {
        throw Object.assign(new Error('Fixture mkdir failure'), { code: 'EACCES' });
      }
      return mkdirSync(directory, ...args);
    };
    try {
      assert.equal(captureExports({ log: line => logLines.push(line) }), true);
      assert.equal(captureExports({ log: line => logLines.push(line) }), true);
    } finally { fs.mkdirSync = mkdirSync; }
    assert.deepEqual(logLines.filter(line => line.includes(blockedLabel)), [
      'could not create the inbox folder for Birch Fixture (EACCES)',
      'could not create the inbox folder for Birch Fixture (EACCES)'
    ]);
    const pathLimitLogs = [];
    fs.lstatSync = (file, ...args) => {
      if (file === blockedPath) throw Object.assign(new Error('Fixture path too long'), { code: 'ENAMETOOLONG' });
      return lstatSync(file, ...args);
    };
    fs.mkdirSync = (directory, ...args) => {
      if (directory === blockedPath) throw Object.assign(new Error('Fixture path too long'), { code: 'ENAMETOOLONG' });
      return mkdirSync(directory, ...args);
    };
    try {
      assert.equal(captureExports({ importDrops: false, log: line => pathLimitLogs.push(line) }), true);
    } finally {
      fs.lstatSync = lstatSync;
      fs.mkdirSync = mkdirSync;
    }
    assert.deepEqual(pathLimitLogs.filter(line => line.includes(blockedLabel)), [
      'could not create the inbox folder for Birch Fixture (ENAMETOOLONG)'
    ]);
    assert.ok(getSegment(accountId, 'birch-check'));
    assert.ok(!fs.existsSync(inbox('Maple')));
    assert.ok(!fs.existsSync(inbox('maple')));

    const statusFor = () => captureStatus(db).find(account => account.label === blockedLabel);
    db.exec('ALTER TABLE export_inbox_state ADD COLUMN last_error TEXT');
    const legacyState = db.prepare('INSERT INTO export_inbox_state VALUES (?, ?, ?, 0, 0, ?)');
    const blockedId = db.prepare('SELECT id FROM provider_accounts WHERE label = ?').get(blockedLabel).id;
    for (const name of ['', '/', '//']) legacyState.run(blockedId, name, blockedPath + path.sep, 'Stale fixture error');
    const databaseChanges = () => db.prepare('SELECT total_changes() AS n').get().n;
    const beforeStatus = databaseChanges();
    assert.match(statusFor().not_imported_reason, /folder missing/);
    assert.ok(!fs.existsSync(blockedPath));
    assert.equal(databaseChanges(), beforeStatus);
    const raceLogs = [];
    fs.mkdirSync = (directory, ...args) => {
      if (directory === blockedPath) {
        mkdirSync(directory, ...args);
        if (process.platform === 'win32') require('../lib/players').privateWindowsAcl(directory, true);
        throw Object.assign(new Error('Fixture mkdir race'), { code: 'EEXIST' });
      }
      return mkdirSync(directory, ...args);
    };
    try {
      assert.equal(captureExports({ importDrops: false, log: line => raceLogs.push(line) }), true);
    } finally { fs.mkdirSync = mkdirSync; }
    assert.deepEqual(raceLogs.filter(line => line.includes(blockedLabel)), []);
    assert.ok(fs.statSync(blockedPath).isDirectory());
    assert.equal(statusFor().not_imported_reason, undefined);

    const opendirSync = fs.opendirSync;
    fs.opendirSync = (file, ...args) => {
      if (file === blockedPath) throw Object.assign(new Error('Fixture inbox read failure'), { code: 'EIO' });
      return opendirSync(file, ...args);
    };
    try { assert.match(statusFor().not_imported_reason, /folder unreadable \(EIO\)/); }
    finally { fs.opendirSync = opendirSync; }
    assert.equal(statusFor().not_imported_reason, undefined);

    if (process.platform !== 'win32') {
      fs.chmodSync(blockedPath, 0o777);
      try {
        assert.equal(captureExports(), true);
        assert.match(statusFor().not_imported_reason, /folder unsafe/);
      } finally { fs.chmodSync(blockedPath, 0o700); }
      assert.equal(statusFor().not_imported_reason, undefined);
      const realFolder = blockedPath + '-aside';
      fs.renameSync(blockedPath, realFolder);
      fs.symlinkSync(realFolder, blockedPath);
      try { assert.match(statusFor().not_imported_reason, /folder unsafe/); }
      finally {
        fs.unlinkSync(blockedPath);
        fs.renameSync(realFolder, blockedPath);
      }
    }
    assert.equal(statusFor().not_imported_reason, undefined);
    assert.equal(db.prepare('SELECT count(*) AS n FROM export_inbox_state WHERE account_id = ?').get(blockedId).n, 3);
    let status;
    assert.equal(runHub(['hub', 'status'], output => { status = JSON.parse(output); }), 0);
    const accepted = status.accounts.find(account => account.label === label255);
    if (process.platform !== 'win32' || !accepted.not_imported_reason) {
      assert.ok(fs.statSync(inbox(label255)).isDirectory());
      assert.equal(accepted.not_imported_reason, undefined);
      assert.ok(accepted.hint);
    }
    ok('status reads live inbox state and ignores legacy reasons, and mkdir failures stay local');
    const refused = status.accounts.find(account => account.label === label256);
    assert.match(refused.not_imported_reason, /cannot be used as an inbox folder name/);
    assert.equal(refused.hint, undefined);
    const app = status.accounts.find(account => account.label === 'ChatGPT A');
    assert.ok(app.last_export_imported);
    assert.ok(app.last_app_chat_save);
    assert.equal(app.hint, undefined);

    for (const colliding of ['Maple', 'maple', 'Cafe\u0301', 'Caf\u00e9', 'Bad:Name', 'CONOUT$.json', '.lock', 'Long'.repeat(64)]) {
      const entry = status.accounts.find(account => account.label === colliding);
      assert.equal(entry.hint, undefined, colliding);
      assert.ok(entry.not_imported_reason, colliding);
    }

    const stale = captureStatus(db, Date.parse(app.last_export_imported) + 8 * 86400000);
    const claudeHint = stale.find(account => account.label === 'Claude A').hint;
    assert.ok(!claudeHint.includes('~/'));
    assert.ok(claudeHint.includes('download it, then move it into ' + path.join(root, '.spar', 'inbox', 'Claude A') + path.sep), claudeHint);
    assert.equal(inboxPath('Claude A', { home: 'C:\\Users\\Ada', pathModule: path.win32 }), 'C:\\Users\\Ada\\.spar\\inbox\\Claude A\\');

    // Verify status query uses the new indexes on conversation_segments and messages.
    const plan = db.prepare(`EXPLAIN QUERY PLAN SELECT max(m.created_at) AS time FROM messages m
      JOIN conversation_segments s ON s.id = m.segment_id
      WHERE s.provider_account_id = ? AND s.imported_from = 'spar-app'`).all(chatgptId).map(row => row.detail).join('\n');
    assert.match(plan, /conversation_segments_account_source/);
    assert.match(plan, /messages_segment_created/);
    ok('hub status uses indexed queries, home-based download-then-move hints and flags colliding or unsafe labels');
  } finally {
    for (const file of chmodRestore) {
      try { fs.chmodSync(file, 0o600); } catch { /* ignore */ }
    }
    db?.close();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
};

if (require.main === module) module.exports();
