'use strict';
let sqlite; try { sqlite = require('node:sqlite'); } catch { sqlite = null; }
if (!sqlite) { console.log('skipped: this Node has no node:sqlite'); process.exit(0); }
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'list-chats-bounded-'));
process.env.HOME = home;
process.env.USERPROFILE = home;

function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

async function main() {
  const { openHub, addAccount } = require('../../lib/hub/store');
  const { createTools, listLimits } = require('../../lib/hub/mcp-tools');
  const quarantine = require('../../lib/hub/quarantine');
  const searchProcess = require('../../lib/hub/search-process');
  const date = '2025-01-01T00:00:00.000Z';
  const dates = Array.from({ length: 12 }, (_, i) => new Date(Date.UTC(2025, 0, 1 + i, 12)).toISOString());
  assert.ok(listLimits, 'the list has no time limits');
  const savedLimits = { totalMs: listLimits.totalMs, walkMs: listLimits.walkMs };
  const restoreLimits = () => { listLimits.totalMs = savedLimits.totalMs; listLimits.walkMs = savedLimits.walkMs; };
  const dbs = [];
  const makeHub = () => {
    const db = openHub(path.join(home, 'hub-' + Math.random().toString(36).slice(2)));
    dbs.push(db);
    return db;
  };
  const setupAccounts = db => {
    const reader = addAccount(db, 'openai', 'Reader');
    const owner = addAccount(db, 'claude', 'Owner');
    const projectId = 'project-1';
    db.prepare('INSERT INTO projects (id, name, instructions, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').run(projectId, 'Project One', '', date, date);
    db.prepare('INSERT INTO access_grants (provider_account_id, project_id, granted_at) VALUES (?, ?, ?)').run(reader, null, date);
    db.prepare('INSERT INTO access_grants (provider_account_id, project_id, granted_at) VALUES (?, ?, ?)').run(reader, projectId, date);
    return { reader, owner, projectId };
  };
  const addMessage = (db, id, segmentId, createdAt, released, localOnly) => {
    db.prepare("INSERT INTO messages VALUES (?, ?, ?, ?, 'user', ?, NULL, ?, NULL, NULL)").run(id, segmentId, id, 1, 'hello ' + id, createdAt);
    db.prepare('INSERT INTO history_trust (message_id, source, trust) VALUES (?, ?, ?)').run(id, 'spar-app', released ? 'released' : 'quarantined');
    if (localOnly) db.prepare('INSERT INTO local_only_messages (message_id) VALUES (?)').run(id);
  };
  const reference = (db, reader) => {
    const readable = quarantine.readerMessage(true);
    const rows = db.prepare(`SELECT c.id, ${quarantine.latestDate(readable)} AS latestDate FROM conversations c WHERE ${quarantine.readerTitle(true)} ORDER BY (latestDate IS NULL), latestDate DESC, id ASC`).all(reader, reader);
    return rows;
  };
  const tool = (db, account) => createTools(db, db.prepare('SELECT * FROM provider_accounts WHERE id = ?').get(account),
    { remote: true, allowGlobalHistory: true }).get('spar_list_conversations');
  const strip = page => ({ items: page.items, total: page.total, has_more: page.has_more });

  try {
    // Main hub: 300 chats.
    {
      restoreLimits();
      const db = makeHub();
      const { reader, owner, projectId } = setupAccounts(db);
      const rand = rng(42);
      const pickDate = () => dates[Math.floor(rand() * dates.length)];
      for (let i = 0; i < 300; i++) {
        const id = 'chat-' + String(i).padStart(3, '0');
        const project = rand() < 0.5 ? projectId : null;
        const created = pickDate();
        db.prepare('INSERT INTO conversations VALUES (?, ?, ?, ?, ?)').run(id, project, 'Chat ' + i, created, created);
        const segments = rand() < 0.5 ? 1 : 2;
        const count = Math.floor(rand() * 7);
        for (let s = 0; s < segments; s++) {
          const segId = id + '-seg-' + s;
          db.prepare('INSERT INTO conversation_segments (id, conversation_id, provider_account_id, native_id, created_at, imported_from) VALUES (?, ?, ?, ?, ?, ?)').run(segId, id, owner, segId, created, 'claude-code-capture');
          const per = s === 0 ? count : Math.floor(rand() * 3);
          for (let m = 0; m < per; m++) addMessage(db, id + '-m-' + s + '-' + m, segId, pickDate(), rand() < 0.5, rand() < 0.2);
        }
      }
      for (const id of ['\u{10000}x', '\uE000x']) {
        const segId = id + '-seg-0';
        db.prepare('INSERT INTO conversations VALUES (?, ?, ?, ?, ?)').run(id, null, 'Chat ' + id, '2099-01-01T00:00:00.000Z', '2099-01-01T00:00:00.000Z');
        db.prepare('INSERT INTO conversation_segments (id, conversation_id, provider_account_id, native_id, created_at, imported_from) VALUES (?, ?, ?, ?, ?, ?)').run(segId, id, owner, segId, '2099-01-01T00:00:00.000Z', 'claude-code-capture');
        addMessage(db, id + '-m-0-0', segId, '2099-01-01T00:00:00.000Z', true, false);
      }
      const bounds = db.prepare(`SELECT ${quarantine.newestAny} AS bound, ${quarantine.latestDate(quarantine.readerMessage(true))} AS latest FROM conversations c`).all(reader);
      for (const row of bounds) {
        if (row.latest !== null) assert.ok(row.bound !== null && row.bound >= row.latest, 'newestAny is not an upper bound for ' + row.latest);
      }
      const list = tool(db, reader);
      const ref = reference(db, reader);
      const joined = [];
      for (let offset = 0; offset < ref.length + 7; offset += 7) {
        const page = await list.run({ limit: 7, offset });
        joined.push(...page.items.map(x => x.id));
        if (offset + page.items.length >= (page.total ?? Infinity)) break;
      }
      const one = await list.run({ limit: 100, offset: 0 });
      assert.deepEqual(joined.slice(0, 100), one.items.map(x => x.id));
      assert.deepEqual(joined.slice(0, ref.length), ref.map(r => r.id));
      assert.equal(new Set(joined).size, joined.length);
      // (b)
      assert.equal(one.total, ref.length);
      const lastOffset = Math.floor(ref.length / 7) * 7;
      const last = await list.run({ limit: 7, offset: lastOffset });
      const beforeLast = await list.run({ limit: 7, offset: Math.max(0, lastOffset - 7) });
      assert.equal(last.has_more, false);
      assert.equal(beforeLast.has_more, ref.length > lastOffset);
      const past = await list.run({ limit: 7, offset: ref.length + 10 });
      assert.deepEqual(strip(past).items, []);
      assert.equal(past.has_more, false);
    }

    // (e) newest not released, older released: position by old date.
    {
      restoreLimits();
      const db = makeHub();
      const { reader, owner } = setupAccounts(db);
      const mk = (id, entries) => {
        db.prepare('INSERT INTO conversations VALUES (?, ?, ?, ?, ?)').run(id, null, id, entries[0][1], entries[0][1]);
        const seg = id + '-seg';
        db.prepare('INSERT INTO conversation_segments (id, conversation_id, provider_account_id, native_id, created_at, imported_from) VALUES (?, ?, ?, ?, ?, ?)').run(seg, id, owner, seg, entries[0][1], 'claude-code-capture');
        entries.forEach(([mid, d, rel], i) => {
          db.prepare("INSERT INTO messages VALUES (?, ?, ?, ?, 'user', ?, NULL, ?, NULL, NULL)").run(mid, seg, mid, i + 1, 'x', d);
          db.prepare('INSERT INTO history_trust (message_id, source, trust) VALUES (?, ?, ?)').run(mid, 'spar-app', rel ? 'released' : 'quarantined');
        });
      };
      mk('mid-chat', [['mid-old', dates[5], true], ['mid-new', dates[11], false]]);
      mk('new-chat', [['new-1', dates[10], true]]);
      mk('old-chat', [['old-1', dates[2], true]]);
      const page = await tool(db, reader).run({ limit: 100, offset: 0 });
      assert.deepEqual(page.items.map(x => x.id), ['new-chat', 'mid-chat', 'old-chat']);
      assert.equal(page.items[1].updated_at, dates[5]);
    }

    // (c) bounded work.
    {
      restoreLimits();
      const db = makeHub();
      const { reader, owner } = setupAccounts(db);
      for (let i = 0; i < 60; i++) {
        const id = 'bounded-' + String(i).padStart(2, '0');
        const d = new Date(Date.UTC(2025, 0, 1, i)).toISOString();
        db.prepare('INSERT INTO conversations VALUES (?, ?, ?, ?, ?)').run(id, null, id, d, d);
        const seg = id + '-seg';
        db.prepare('INSERT INTO conversation_segments (id, conversation_id, provider_account_id, native_id, created_at, imported_from) VALUES (?, ?, ?, ?, ?, ?)').run(seg, id, owner, seg, d, 'claude-code-capture');
        addMessage(db, id + '-m', seg, d, true, false);
      }
      let checks = 0;
      const originalPrepare = db.prepare.bind(db);
      db.prepare = sql => {
        const stmt = originalPrepare(sql);
        if (typeof sql === 'string' && sql.includes('AS updated_at FROM conversations c WHERE c.id = ?')) {
          const originalGet = stmt.get;
          stmt.get = (...args) => { checks++; return originalGet.apply(stmt, args); };
        }
        return stmt;
      };
      const list = tool(db, reader);
      listLimits.totalMs = 0;
      try {
        const page = await list.run({ limit: 5, offset: 0 });
        assert.equal(page.total, null);
        assert.equal(page.has_more, true);
        assert.equal(page.items.length, 5);
        assert.ok(checks < 20, 'checks=' + checks);
      } finally { restoreLimits(); }
    }

    // (d) timeout.
    {
      restoreLimits();
      const db = makeHub();
      const { reader, owner } = setupAccounts(db);
      db.prepare('INSERT INTO conversations VALUES (?, ?, ?, ?, ?)').run('t-1', null, 't-1', date, date);
      db.prepare('INSERT INTO conversation_segments (id, conversation_id, provider_account_id, native_id, created_at, imported_from) VALUES (?, ?, ?, ?, ?, ?)').run('t-1-seg', 't-1', owner, 't-1-seg', date, 'claude-code-capture');
      addMessage(db, 't-1-m', 't-1-seg', date, true, false);
      listLimits.walkMs = -1;
      try {
        await assert.rejects(async () => tool(db, reader).run({ limit: 5, offset: 0 }), err => err.message === searchProcess.timedOut);
      } finally { restoreLimits(); }
    }
  } finally {
    restoreLimits();
    for (const db of dbs) db.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
}

main().catch(err => { console.error(err); process.exitCode = 1; });
