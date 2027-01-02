'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { openHub, addAccount, addProject, grant } = require('../lib/hub/store');
const q = require('../lib/hub/quarantine');
const standing = require('../lib/hub/standing');
const sync = require('../lib/hub/sync');

module.exports = function messagesOnly(ok) {
  const root = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'spar-aster-'));
  const dir = path.join(root, 'hub');
  const db = openHub(dir);
  const tty = path.join(root, 'terminal.cjs');
  fs.writeFileSync(tty, `
    process.stdin.isTTY = true;
    const write = process.stderr.write.bind(process.stderr);
    process.stderr.write = function (text, ...rest) {
      if (process.env.ASTER_EDIT && String(text).includes('Type release')) {
        const db = require(process.env.ASTER_STORE).openHub();
        db.exec(process.env.ASTER_EDIT);
        db.close();
      }
      return write(text, ...rest);
    };
  `);
  function run(args, input = 'release\n', extra = {}, hub = dir) {
    return spawnSync(process.execPath, [...process.execArgv.filter(a => a === '--experimental-sqlite'),
      ...(input === null ? [] : ['--require', tty]), path.resolve(__dirname, '../bin/spar.js'),
      'history', 'release', ...args], { input: input ?? '', encoding: 'utf8', timeout: 5000, env: {
        ...process.env, HOME: root, USERPROFILE: root, SPAR_HUB_DIR: hub, SPAR_PLAYER: '', CLAUDECODE: '',
        CODEX_THREAD_ID: '', CODEX_SESSION_ID: '', GEMINI_CLI: '', ASTER_EDIT: '', ASTER_STORE: require.resolve('../lib/hub/store'), ...extra
      } });
  }
  const flag = '--messages-only';
  const chat = ['aster', flag];
  const account = ['--account=Linden', flag];
  const refuse = (result, reason) => {
    assert.ok(result.status > 0, result.stderr);
    assert.match(result.stderr, reason);
  };
  function heldFiles(hub, conversation, date) {
    const message = hub.prepare("SELECT id FROM messages WHERE content='AmberCloud'").get().id;
    hub.prepare("INSERT INTO attachments VALUES ('fern',?,'Fern.txt','file','present','/Mallow',x'4269726368')").run(message);
    require('../lib/hub/artifacts').saveArtifacts(hub, { id: conversation, started_at: date }, [
      { path: '/Mallow/Reed.txt', name: 'Reed.txt', text: 'ReedPrivate', sha256: 'reed' }
    ]);
    hub.exec("DELETE FROM history_trust WHERE message_id IN (SELECT id FROM messages WHERE native_id LIKE 'artifact:%')");
    assert.equal(q.preview(hub, conversation).files.size, 2);
  }
  function retained(args) {
    const home = fs.mkdtempSync(path.join(root, 'retained-'));
    const hub = openHub(home);
    try {
      const project = { name: 'Iris', id: addProject(hub, 'Iris') };
      const owner = { label: 'Linden', provider: 'codex', id: addAccount(hub, 'codex', 'Linden') };
      const other = { label: 'Ash', provider: 'claude', id: addAccount(hub, 'claude', 'Ash') };
      for (const reader of [owner, other]) grant(hub, reader.id, project.id);
      require('../lib/hub/continuity').setCrossAccountResume(hub, other.id, true);
      const date = new Date().toISOString();
      hub.prepare("INSERT INTO conversations VALUES ('aster',?,'Aster',?,?)").run(project.id, date, date);
      hub.prepare("INSERT INTO conversation_segments VALUES ('twig','aster',?,'twig',NULL,'spar-app',?,NULL)").run(owner.id, date);
      hub.prepare("INSERT INTO messages VALUES ('leaf','twig',NULL,1,'user','AmberCloud',NULL,?,NULL,NULL)").run(date);
      heldFiles(hub, 'aster', date);
      assert.equal(q.release(hub, 'aster').attachments, 2);
      hub.prepare("INSERT INTO messages VALUES ('oak','twig',NULL,2,'user','HiddenOak',NULL,?,NULL,NULL)").run(date);
      assert.deepEqual(q.hiddenChats(hub, owner.id), ['aster']);
      assert.deepEqual([...q.preview(hub, 'aster').messages.keys()], ['oak']);
      assert.equal(hub.prepare("SELECT released FROM attachment_trust WHERE attachment_id='fern'").get().released, 1);
      // A hidden-chat notice covers the held sibling. Explicit releases still apply without saved_by.
      function check(after) {
        assert.equal(q.preview(hub, 'aster').files.size, 0);
        for (const reader of [owner, other]) for (const remote of [false, true]) {
          const tools = require('../lib/hub/mcp-tools').createTools(hub, reader, { remote });
          const read = name => tools.get(name).run({ conversation: 'aster' });
          const search = query => tools.get('spar_search_history').run({ query }).items;
          const recall = query => require('../lib/hub/recall').brief(hub, project, reader.id, query, null,
            { connector: true, deep: true, remote }).body;
          const page = JSON.stringify(read('spar_get_messages'));
          const resume = JSON.stringify(read('spar_resume_context'));
          assert.equal(page.includes('HiddenOak'), after);
          assert.equal(search('HiddenOak').length, Number(after));
          assert.equal(recall('HiddenOak').includes('HiddenOak'), after);
          assert.match(page, /AmberCloud/);
          assert.match(resume, /Fern\.txt/);
          assert.match(resume, /Birch/);
          assert.equal(page.includes('ReedPrivate'), !remote);
          assert.equal(resume.includes('Reed.txt'), !remote);
          assert.equal(search('ReedPrivate').length, Number(!remote));
          assert.doesNotMatch(recall('ReedPrivate'), /ReedPrivate/);
          const replies = JSON.stringify([page, resume, read('spar_get_conversation'), search('AmberCloud'),
            search('ReedPrivate'), recall('AmberCloud'), recall('ReedPrivate')]);
          assert.doesNotMatch(replies, /Mallow/);
          if (remote) assert.doesNotMatch(replies, /ReedPrivate|Reed\.txt/);
        }
      }
      check(false);
      const result = run(args, 'release\n', {}, home);
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stderr, /1 message\?.*0 attachments stay held/is);
      assert.deepEqual(JSON.parse(result.stdout), { released: 1, attachments: 0, changed: 0 });
      assert.deepEqual(q.hiddenChats(hub, owner.id), []);
      check(true);
      ok(args[0] + ' checks retained approvals on an unproven app piece');
    } finally { hub.close(); }
  }
  function paired(args, alreadyHeld) {
    const folder = fs.mkdtempSync(path.join(root, 'pair-'));
    const sender = path.join(folder, 'sender');
    const receiver = path.join(folder, 'receiver');
    const shared = path.join(folder, 'shared');
    fs.mkdirSync(shared);
    const from = openHub(sender);
    const peer = openHub(receiver);
    const keys = new Map();
    const keystore = { put: ({ device }, key) => keys.set(device, key), get: ({ device }) => keys.get(device) };
    const tick = hub => assert.equal(sync.syncIfEnabled(hub, keystore).last_error, undefined);
    const date = new Date().toISOString();
    try {
      const project = addProject(from, 'Iris');
      const owner = addAccount(from, 'codex', 'Linden');
      from.prepare("INSERT INTO conversations VALUES ('aster',?,'Aster',?,?)").run(project, date, date);
      from.prepare("INSERT INTO conversation_segments VALUES ('twig','aster',?,'twig',NULL,'spar-app',?,NULL)").run(owner, date);
      from.prepare("INSERT INTO messages VALUES ('leaf','twig',NULL,1,'user','AmberCloud',NULL,?,NULL,NULL)").run(date);
      heldFiles(from, 'aster', date);
      sync.init(from, shared, { keystore });
      const { group_id: group, device } = sync.config(from);
      const join = () => sync.configure(peer, shared, { group, key: keys.get(device), keystore });
      const chatRow = () => peer.prepare("SELECT id, project_id FROM conversations WHERE title='Aster'").get();
      if (alreadyHeld) {
        tick(from);
        join();
        tick(peer);
        heldFiles(peer, chatRow().id, date);
        // One file has no approval. The other's old approval is blocked by its held parent.
        peer.exec("UPDATE attachment_trust SET released=(attachment_id='fern')");
        assert.equal(q.preview(peer, chatRow().id).files.size, 2);
      }
      const released = run(args, 'release\n', {}, sender);
      assert.equal(released.status, 0, released.stderr);
      assert.equal(JSON.parse(released.stdout).attachments, args.includes(flag) ? 0 : 2);
      assert.equal(q.preview(from, 'aster').messages.size, 0);
      tick(from);
      if (!alreadyHeld) join();
      tick(peer);
      const { id: conversation, project_id: projectId } = chatRow();
      const reader = { label: 'Ash', provider: 'claude', id: addAccount(peer, 'claude', 'Ash') };
      grant(peer, reader.id, projectId);
      require('../lib/hub/continuity').setCrossAccountResume(peer, reader.id, true);
      function check(visible) {
        assert.equal(peer.prepare('SELECT count(*) n FROM attachments').get().n, alreadyHeld ? 2 : 0);
        assert.equal(q.preview(peer, conversation).files.size, alreadyHeld ? 2 : 0);
        for (const remote of [false, true]) {
          const tools = require('../lib/hub/mcp-tools').createTools(peer, reader, { remote });
          const search = query => tools.get('spar_search_history').run({ query }).items;
          const matches = search('AmberCloud');
          assert.equal(matches.length, Number(visible));
          for (const query of ['Birch', 'ReedPrivate', 'Fern', 'Reed', 'Mallow']) assert.deepEqual(search(query), []);
          const replies = [matches];
          for (const name of ['spar_get_messages', 'spar_get_conversation', 'spar_resume_context']) {
            const read = () => tools.get(name).run({ conversation });
            if (visible) replies.push(read());
            else assert.throws(read, error => {
              replies.push(error.message);
              return /unknown conversation/i.test(error.message);
            });
          }
          if (visible) assert.match(JSON.stringify(replies[1]), /AmberCloud/);
          else assert.doesNotMatch(JSON.stringify(replies), /AmberCloud/);
          replies.push(require('../lib/hub/recall').brief(peer, { id: projectId, name: 'Iris' }, reader.id,
            'AmberCloud ReedPrivate', null, { connector: true, deep: true, remote }));
          assert.doesNotMatch(JSON.stringify(replies), /Fern|Reed|Mallow|Birch|QmlyY2g/);
        }
      }
      const content = peer.prepare('SELECT content FROM messages WHERE id=?');
      const held = [...q.preview(peer, conversation).messages.keys()].map(id => content.get(id).content).sort();
      assert.deepEqual(held, alreadyHeld ? ['AmberCloud', 'ReedPrivate'] : ['AmberCloud']);
      check(false);
      const approval = run([conversation, flag], 'release\n', {}, receiver);
      assert.equal(approval.status, 0, approval.stderr);
      assert.equal(JSON.parse(approval.stdout).released, alreadyHeld ? 2 : 1);
      check(true);
      tick(peer);
      tick(from);
      tick(peer);
      check(true);
      return held;
    } finally {
      peer.close();
      from.close();
    }
  }
  function race(args, byAccount) {
    const home = fs.mkdtempSync(path.join(root, 'race-'));
    const hub = openHub(home);
    try {
      const owner = addAccount(hub, 'codex', 'Linden');
      const other = addAccount(hub, 'claude', 'Ash');
      const date = new Date().toISOString();
      for (const id of ['stable', 'leaving', 'entering']) {
        const outside = id === 'entering';
        hub.prepare('INSERT INTO conversations VALUES (?,NULL,?,?,?)').run(id, id, date, date);
        hub.prepare('INSERT INTO conversation_segments VALUES (?,?,?,?,NULL,?,?,NULL)')
          .run(id, id, outside && byAccount ? other : owner, id, outside && !byAccount ? 'import' : 'spar-app', date);
        hub.prepare("INSERT INTO messages VALUES (?,?,NULL,1,'user',?,NULL,?,NULL,NULL)").run(id, id, id, date);
      }
      hub.exec("INSERT INTO messages VALUES ('edit','stable',NULL,2,'user','Before',NULL,'2026',NULL,NULL)");
      const move = byAccount
        ? `provider_account_id=CASE id WHEN 'leaving' THEN '${other}' ELSE '${owner}' END`
        : "imported_from=CASE id WHEN 'leaving' THEN 'import' ELSE 'spar-app' END";
      const preview = () => [...q.preview(hub, null, byAccount ? null : 'app-capture', false, byAccount ? owner : null, true).messages.keys()].sort();
      assert.deepEqual(preview(), ['edit', 'leaving', 'stable']);
      const result = run(args, 'release\n', { ASTER_EDIT: `
        UPDATE messages SET content='After' WHERE id='edit';
        INSERT INTO messages VALUES ('late','stable',NULL,3,'user','New',NULL,'2026',NULL,NULL);
        UPDATE conversation_segments SET ${move} WHERE id IN ('leaving','entering')` }, home);
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stderr, /release 3 messages/);
      assert.deepEqual(JSON.parse(result.stdout.split('\n')[0]), { released: 1, attachments: 0, changed: 4 });
      assert.deepEqual(preview(), ['edit', 'entering', 'late']);
      assert.deepEqual([...q.preview(hub, 'leaving').messages.keys()], ['leaving']);
      assert.deepEqual([...q.preview(hub, 'stable').messages.keys()].sort(), ['edit', 'late']);
      ok(args[0] + ' holds arrivals, edits and chats moving in or out during confirmation');
    } finally { hub.close(); }
  }
  try {
    for (const args of [account, chat, ['--source', 'app-capture', flag]]) retained(args);
    for (const alreadyHeld of [false, true]) {
      const normal = paired(['aster'], alreadyHeld);
      ok('Normal release leaves Aster held on ' + (alreadyHeld ? 'a PC with held files' : 'a fresh PC'));
      assert.deepEqual(paired(chat, alreadyHeld), normal);
      ok('Messages-only matches normal approval and keeps files private on ' + (alreadyHeld ? 'a PC with held files' : 'a fresh PC'));
    }
    race(['--source', 'app-capture', flag], false);
    race(account, true);
    const project = { name: 'Iris', id: addProject(db, 'Iris') };
    const owner = { label: 'Linden', provider: 'codex', id: addAccount(db, 'codex', 'Linden') };
    const other = { label: 'Ash', provider: 'claude', id: addAccount(db, 'claude', 'Ash') };
    for (const account of [owner, other]) grant(db, account.id, project.id);
    require('../lib/hub/continuity').setCrossAccountResume(db, other.id, true);
    const date = new Date().toISOString();
    db.prepare("INSERT INTO conversations VALUES ('aster',?,'Aster',?,?)").run(project.id, date, date);
    db.prepare("INSERT INTO conversation_segments VALUES ('twig','aster',?,'twig',NULL,'spar-app',?,NULL)").run(owner.id, date);
    db.prepare("INSERT INTO messages VALUES ('leaf','twig',NULL,1,'user','AmberCloud',NULL,?,NULL,NULL), ('oak','twig',NULL,2,'user','Oak',NULL,?,NULL,NULL)").run(date, date);
    db.prepare("INSERT INTO checkpoints VALUES ('bud','aster',?,'Review','[]','[]','[]','[]','[]','[]','[]',?,?)").run(project.id, owner.id, date);
    db.exec("INSERT INTO import_keys VALUES ('checkpoint','bud-key','bud')");
    heldFiles(db, 'aster', date);
    db.exec("DELETE FROM history_trust; UPDATE attachment_trust SET released=1");
    standing.set(db, 'gemini-web', true);
    const settings = standing.list(db);
    refuse(run(['--checkpoint=bud', flag]), /Usage: spar history release.*--messages-only/);
    refuse(run([...chat, '--yes']), /Usage/);
    refuse(run(chat, null), /interactive terminal/);
    refuse(run([...account, '--yes'], null, { CODEX_THREAD_ID: 'iris' }), /AI session/);
    for (const args of [chat, ['--source', 'app-capture', flag], account]) {
      refuse(run(args, 'release\n', { SPAR_PLAYER: '1' }), /Only the owner/);
      refuse(run(args, 'Release\n'), /cancelled/);
      const closed = run(args, '');
      assert.match(closed.stderr, /owner must approve.*each computer.*Type release/is);
      assert.equal(q.preview(db, 'aster').messages.size, 3);
      assert.equal(db.prepare('SELECT count(*) n FROM history_release_log').get().n, 0);
    }
    ok('Aster selector, owner, terminal, exact word and closed prompt checks');
    const result = run(chat, 'release\n', { ASTER_EDIT: `
      UPDATE messages SET content='Drift' WHERE id='oak';
      INSERT INTO messages VALUES ('late','twig',NULL,3,'user','Dusk',NULL,'2026',NULL,NULL)` });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /aster.*3 messages.*2 attachments stay held.*every player and app.*no undo.*Type release/is);
    assert.match(result.stderr, /count includes any file entries.*text from held files stays hidden/is);
    assert.doesNotMatch(result.stderr, /Fern|Reed/);
    assert.deepEqual(JSON.parse(result.stdout.split('\n')[0]), { released: 2, attachments: 0, changed: 2 });
    assert.deepEqual([...q.preview(db, 'aster').messages.keys()], ['late', 'oak']);
    assert.equal(q.preview(db, 'aster').checkpoints.size, 1);
    assert.deepEqual(standing.list(db), settings);
    for (const [reader, remote] of [[other, false], [other, true], [owner, false], [owner, true]]) {
      const tools = require('../lib/hub/mcp-tools').createTools(db, reader, { remote });
      const read = name => tools.get(name).run({ conversation: 'aster' });
      const search = query => tools.get('spar_search_history').run({ query }).items;
      const brief = require('../lib/hub/recall').brief(db, project, reader.id, 'AmberCloud ReedPrivate', null, { connector: true, deep: true, remote });
      const page = read('spar_get_messages');
      assert.match(JSON.stringify(page), /AmberCloud/);
      assert.equal(search('AmberCloud').length, 1);
      assert.deepEqual(search('ReedPrivate'), []);
      assert.doesNotMatch(JSON.stringify([page, read('spar_get_conversation'), read('spar_resume_context'),
        search('AmberCloud'), brief]), /Drift|Dusk|Fern|ReedPrivate|Reed.txt|Mallow|Birch|QmlyY2g/);
    }
    ok('Aster held attachments and extracted text stay private across local and remote tools');
    for (const args of [account, ['--source', 'app-capture', flag], [...account, '--yes']]) {
      db.exec("UPDATE messages SET content=content WHERE id='leaf'");
      const result = run(args, args.includes('--yes') ? null : 'release\n');
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stderr, args === account || args.includes('--yes') ? /Linden/ : /app-capture/);
      assert.doesNotMatch(result.stderr, /Fern|Reed/);
      assert.match(result.stderr, /attachments stay held.*every player and app.*no undo/is);
      assert.deepEqual(JSON.parse(result.stdout), { released: args === account ? 3 : 1, attachments: 0, changed: 0 });
      assert.match(run(args).stdout, /no held messages/i);
    }
    assert.match(run(chat).stdout, /no held messages/i);
    assert.equal(q.preview(db, 'aster').files.size, 2);
    const folder = fs.mkdtempSync(path.join(root, 'paired-'));
    const keys = new Map();
    const keystore = { put: ({ device }, key) => keys.set(device, key), get: ({ device }) => keys.get(device) };
    const pc = path.join(root, 'pc');
    const peer = openHub(pc);
    try {
      sync.init(db, folder, { keystore });
      const { group_id: group, device } = sync.config(db);
      sync.syncIfEnabled(db, keystore);
      sync.configure(peer, folder, { group, key: keys.get(device), keystore });
      sync.syncIfEnabled(peer, keystore);
      const synced = q.preview(peer, null, 'sync');
      assert.equal(synced.messages.size, 3);
      assert.equal(peer.prepare('SELECT count(*) n FROM attachments').get().n, 0);
      const [message] = synced.messages.keys();
      peer.prepare("INSERT INTO attachments VALUES ('sedge',?,'Sedge.txt','file','present',NULL,x'41')").run(message);
      peer.exec("UPDATE attachment_trust SET released=1");
      assert.equal(JSON.parse(run(['--source', 'sync', flag], 'release\n', {}, pc).stdout).released, 3);
      sync.syncIfEnabled(peer, keystore);
      sync.syncIfEnabled(db, keystore);
      sync.syncIfEnabled(peer, keystore);
      const after = q.preview(peer, null, 'sync');
      assert.equal(after.messages.size, 0);
      assert.deepEqual([...after.files.keys()], ['sedge']);
      assert.equal(q.preview(db, 'aster').files.size, 2);
    } finally { peer.close(); }
    assert.equal(JSON.parse(run(['aster']).stdout).attachments, 2);
    db.exec("UPDATE messages SET content='Meadow' WHERE id='oak'");
    assert.equal(JSON.parse(run(chat).stdout).released, 1);
    assert.equal(q.preview(db, 'aster').files.size, 0, 'already readable files stay readable');
    ok('Linden account, script, source, repeat, paired hub and later file release');
  } finally {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
};
