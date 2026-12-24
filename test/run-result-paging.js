'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { openHub, addProject, addAccount, grant } = require('../lib/hub/store');
const { startMatch, saveMatch } = require('../lib/hub/matches');
const { release } = require('../lib/hub/quarantine');
const { initialize, runScope } = require('../lib/hub/runs');
const { createTools } = require('../lib/hub/mcp-tools');
const { callTool } = require('../lib/hub/mcp');
const { createMcpHandler } = require('../lib/remote/bridge');

function makeNumberedReply(targetChars, prefix = '') {
  const parts = prefix ? [prefix] : [];
  let length = prefix.length;
  for (let i = 0; length < targetChars; i++) {
    const line = `L${String(i).padStart(5, '0')}: "quote" \\slash\\ prose.\n`;
    parts.push(line);
    length += line.length;
  }
  return parts.join('').slice(0, targetChars);
}

function saveFinishedRun(db, account, project, { players, replies, mode = 'fast', closer = false, resultSequence, synced = false, keyAlias, model, notices }) {
  const stamp = new Date().toISOString();
  const match = startMatch({ players, files: [], models: {}, efforts: {} }, 'Long reply paging task', false);
  if (mode === 'fast') match.run_mode = 'fast';
  if (closer === false) match.closer = false;
  if (resultSequence !== undefined) {
    match.result = { sequence: resultSequence, player: players[(resultSequence - 1) % players.length] };
  }
  match.turns = replies.map((reply, index) => ({
    turn: index + 1,
    sequence: index + 1,
    round: Math.floor(index / players.length) + 1,
    side: match.players[index % players.length].side,
    attempts: [{ prompt: 'Long reply paging task', started_at: stamp, ended_at: stamp, reply, key_alias: keyAlias }]
  }));
  if (model) match.players[0].requested_model = model;
  Object.assign(match, {
    ...(notices && { notices }),
    connector_project: project,
    connector_account: account,
    status: 'finished',
    ended_at: stamp,
    outcome: { ended_reason: 'limit', completed_turns: replies.length },
    ...(synced && { sync_origin: 'peer-device' })
  });
  delete match.writer;
  if (!synced) {
    db.prepare('INSERT INTO connector_runs (id, account_id, project_id, plan, created, started) VALUES (?, ?, ?, ?, ?, ?)')
      .run(match.id, account, project, JSON.stringify({ players, turns: replies.length }), stamp, stamp);
  }
  saveMatch(db, match);
  return match;
}

module.exports = async function testRunResultPaging(ok = () => {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'spar-paging-'));
  const dir = path.join(root, 'hub');
  const db = openHub(dir);
  try {
    initialize(db);
    const project = addProject(db, 'Blue Lake Supply');
    const account = addAccount(db, 'remote', 'Claude');
    grant(db, account, project);
    db.prepare('INSERT INTO connector_permissions VALUES (?, ?, ?)').run(account, project, runScope);

    const activation = { mode: 'PRIVATE', run: 'paging-test', pid: process.pid, dir, port: 1 };
    const client = { id: account, name: 'Claude', approved: true, revoked: false, last_used: new Date().toISOString() };
    const store = {
      state: () => activation,
      config: () => ({ clients: [client] }),
      saveConfig: () => {},
      lock: fn => fn(),
      audit: () => {},
      checkSynthetic: () => {}
    };
    db.exec('CREATE TABLE IF NOT EXISTS remote_checkpoint_grants (account_id TEXT, project_id TEXT, PRIMARY KEY (account_id, project_id))');
    const handlerFor = mode => createMcpHandler({
      activation: { ...activation, mode }, db, identity: null, store: { ...store, state: () => ({ ...activation, mode }) },
      checkRuns: () => {}, checkPrivate: () => {}, stops: new Set()
    });
    const localTools = createTools(db, { id: account, provider: 'remote' }, {
      local: true, connector: { authorize: () => true }, runAccess: 'local'
    });

    const assertHeld = (result, count) => assert.deepEqual(result, {
      isError: true,
      content: [{ type: 'text', text: 'Run access denied. ' + count }]
    });
    const callLocal = (name, args, expectedCount) => {
      const res = callTool(localTools, { name: 'spar_' + name, arguments: args });
      if (expectedCount) return assertHeld(res, expectedCount);
      assert.notEqual(res.isError, true, `local ${name} failed: ${res.content?.[0]?.text}`);
      return JSON.parse(res.content[0].text);
    };

    let rpcId = 0;
    const remote = handler => async (name, args, expectedCount) => {
      const raw = JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method: 'tools/call', params: { name: 'spar_' + name, arguments: args } });
      let reply;
      const send = (status, body, headers = {}) => { reply = { status, body, headers }; };
      const json = (status, data, headers = {}) => send(status, JSON.stringify(data), { 'Content-Type': 'application/json', ...headers });
      const transportAudit = () => ({ accept: 'json', protocol_version: '2025-11-25', response: 'json', progress_sent: 0 });
      const outcome = handler.handle(client, raw, store.config(), send, json, new AbortController().signal, 0, undefined, transportAudit);
      if (typeof outcome?.afterLock === 'function') await outcome.afterLock();
      assert.equal(reply.status, 200, `remote ${name} returned HTTP ${reply.status}: ${reply.body}`);
      assert.ok(Buffer.byteLength(reply.body) <= 40_000, `remote ${name} body exceeded 40,000 (${Buffer.byteLength(reply.body)})`);
      if (name === 'get_run') assert.ok(Buffer.byteLength(reply.body) < 38_000, `remote ${name} needs framing headroom, got ${Buffer.byteLength(reply.body)} bytes`);
      const parsed = JSON.parse(reply.body);
      assert.equal(parsed.error, undefined, `remote ${name} RPC error: ${JSON.stringify(parsed.error)}`);
      if (expectedCount) return assertHeld(parsed.result, expectedCount);
      assert.notEqual(parsed.result.isError, true, `remote ${name} tool error: ${parsed.result.content?.[0]?.text}`);
      return JSON.parse(parsed.result.content[0].text);
    };

    const callRemote = remote(handlerFor('PRIVATE'));
    const callRuns = remote(handlerFor('RUNS'));

    // b241c77c, 16 Dec: one Codex relay turn, 6,792 characters. Before #74
    // selecting a player suppressed the result and solo runs omitted player_replies.
    const codexReply = 'a'.repeat(5000) + 'b'.repeat(1792);
    const solo = saveFinishedRun(db, account, project, { players: ['codex'], replies: [codexReply], mode: 'relay' });
    for (const call of [callLocal, callRemote, callRuns]) {
      const tail = await call('get_run_result', { run_id: solo.id, player: 'codex', offset: 5000 });
      assert.equal(tail.player_replies?.[0]?.reply, codexReply.slice(5000));
      assert.equal(tail.player_replies[0].next_offset, null);
      assert.equal(tail.player_replies[0].turn, 1);
    }

    // Count the complete wire envelope even for an immediate wait and a follow.
    const dense = saveFinishedRun(db, account, project, { players: ['codex'], replies: ['界'.repeat(30_000)], mode: 'relay' });
    for (const call of [callRemote, callRuns]) {
      for (const args of [{ progress: false, wait_seconds: 1 }, { progress: true, wait_seconds: 0 }]) {
        const page = await call('get_run', { run_id: dense.id, ...args });
        assert.equal(page.result.next_offset, page.result.reply.length);
      }
    }

    // Exercise the actual line protocol, including the stdio worker's serialization.
    const child = require('node:child_process').spawn(process.execPath, [
      ...process.execArgv.filter(arg => arg === '--experimental-sqlite'),
      path.join(__dirname, '../bin/spar.js'), 'mcp', '--as', 'Claude'
    ], { env: { ...process.env, HOME: root, USERPROFILE: root, SPAR_HUB_DIR: dir }, stdio: ['pipe', 'pipe', 'inherit'] });
    const closed = new Promise(resolve => child.once('close', resolve));
    const lines = require('node:readline').createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    const request = async (method, params) => {
      const id = ++rpcId;
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      const response = JSON.parse((await lines.next()).value);
      assert.equal(response.id, id);
      assert.equal(response.error, undefined);
      return response.result;
    };
    const stdio = async (name, args) => {
      const result = await request('tools/call', { name: 'spar_' + name, arguments: args });
      assert.notEqual(result.isError, true, result.content[0].text);
      return JSON.parse(result.content[0].text);
    };
    try {
      await request('initialize', { protocolVersion: '2025-11-25' });
      const { tools } = await request('tools/list', {});
      for (const [name, cursor] of [['spar_get_run_result', 'offset'], ['spar_get_run_events', 'text_offset']]) {
        const description = tools.find(tool => tool.name === name).description;
        assert.ok(description.includes(cursor + ' to') || description.includes(cursor + ' set to'));
        assert.match(description, /next_offset until null/);
      }
      const players = ['claude', 'codex', 'gemini'];
      const replies = ['界😀'.repeat(2000), 'a界😀'.repeat(4000), '界😀'.repeat(30_000)];
      const mixed = saveFinishedRun(db, account, project, { players, replies });
      for (const call of [stdio, callRemote, callRuns]) {
        const tail = await call('get_run_result', { run_id: mixed.id, player: 'gemini', offset: 5000 });
        assert.ok(tail.next_offset > 5000);
        assert.equal(tail.next_offset, tail.player_replies[0].next_offset);
        for (const [index, player] of players.entries()) {
          for (const selector of [{ player }, { turn: index + 1 }, { sequence: index + 1 }]) {
            let offset = 0;
            let full = '';
            do {
              const run_id = mixed.id;
              const data = selector.sequence
                ? await call('get_run_events', { run_id, ...selector, text_offset: offset })
                : await call('get_run_result', { run_id, ...selector, offset });
              const page = (data.items ?? data.turns ?? data.player_replies)[0];
              assert.ok(page.reply.length);
              assert.equal(data.next_offset, page.next_offset);
              full += page.reply;
              if (index < 2) assert.equal(page.next_offset, null);
              if (page.next_offset !== null) assert.ok(page.next_offset > offset);
              offset = page.next_offset;
            } while (offset !== null);
            assert.equal(full, replies[index]);
          }
        }
      }
      const noisy = saveFinishedRun(db, account, project, { players, replies, notices: ['界'.repeat(14_000)] });
      for (const call of [callRemote, callRuns]) {
        const selected = await call('get_run_result', { run_id: noisy.id, player: 'codex' });
        assert.equal(selected.message_details_omitted, true);
        assert.equal(selected.next_offset, null);
        assert.equal(selected.player_replies[0].reply, replies[1]);
      }
      const oversized = saveFinishedRun(db, account, project, { players, replies, keyAlias: '界'.repeat(8000) });
      for (const call of [callRemote, callRuns]) {
        for (const name of ['get_run_events', 'get_run_result']) {
          const data = await call(name, { run_id: oversized.id });
          assert.equal(data.message_details_omitted, true);
          assert.equal((data.items ?? data.turns).length, 3);
          const selected = await call(name, { run_id: oversized.id, turn: 2 });
          const page = (selected.items ?? selected.turns)[0];
          assert.equal(page.next_offset, null);
          assert.equal(page.reply, replies[1]);
        }
      }
      // A page without labels leaves the stored labels alone.
      const labelled = saveFinishedRun(db, account, project, { players: ['claude'], replies: ['Blue kite. '.repeat(100)], mode: 'relay', keyAlias: 'k'.repeat(38_000), model: 'maple-model' });
      for (const call of [callRemote, callRuns]) {
        const bare = await call('get_run_result', { run_id: labelled.id, turn: 1 });
        assert.equal(bare.message_details_omitted, true);
        assert.equal(bare.turns[0].model, undefined);
        const again = await stdio('get_run_result', { run_id: labelled.id, turn: 1 });
        assert.equal(again.turns[0].model, 'maple-model');
        assert.ok(again.turns[0].key_alias.startsWith('kkk'));
      }
      // A large label must not turn a long reply into many small pages.
      const long = makeNumberedReply(60_000);
      for (const size of [38_000, 36_000]) {
        const { id: run_id } = saveFinishedRun(db, account, project, { players: ['claude'], replies: [long], mode: 'relay', keyAlias: 'k'.repeat(size) });
        for (const call of [callRemote, callRuns]) {
          for (const selector of [{}, { player: 'claude' }, { turn: 1 }, { sequence: 1 }]) {
            let full = '';
            let offset = 0;
            let pages = 0;
            do {
              const data = selector.sequence
                ? await call('get_run_events', { run_id, ...selector, text_offset: offset })
                : await call('get_run_result', { run_id, ...selector, offset });
              const page = selector.sequence ? data.items[0] : selector.turn ? data.turns[0] :
                selector.player ? data.player_replies[0] : data;
              full += page.reply;
              offset = page.next_offset;
              pages++;
            } while (offset !== null && pages <= 5);
            assert.equal(pages, 5, `label ${size}, ${JSON.stringify(selector)}`);
            assert.equal(full, long);
          }
          const listed = await call('get_run_events', { run_id });
          assert.equal(listed.items[0].reply.length, 12_000, `label ${size}, event list`);
        }
      }
      // Once a large label is left out, the player and turn answers share the space again.
      const threeAnswers = ['a', 'b', 'c'].map(letter => letter.repeat(6000));
      const wide = saveFinishedRun(db, account, project, { players, replies: threeAnswers, mode: 'relay', model: 'm'.repeat(36_000) });
      for (const call of [callRemote, callRuns]) {
        const data = await call('get_run_result', { run_id: wide.id });
        assert.equal(data.message_details_omitted, true);
        const lengths = [data, ...data.turns, ...data.player_replies].map(part => part.reply.length);
        assert.equal(lengths.length, 7);
        assert.ok(lengths.every(length => length > 4000 && length === lengths[0]), `answer lengths ${lengths}`);
      }
      // Count emoji the same way as the page cursor.
      const emojiRun = saveFinishedRun(db, account, project, { players: ['claude'], replies: ['😀'.repeat(5000) + 'a'.repeat(55_000)], mode: 'relay', keyAlias: 'k'.repeat(17_000) });
      for (const call of [callRemote, callRuns]) {
        const page = await call('get_run_result', { run_id: emojiRun.id, turn: 1 });
        assert.equal(page.next_offset, 12_000);
      }
      for (const length of [4999, 5000, 5001, 12_000, 60_000]) {
        const original = length === 60_000
          ? Array.from({ length: 100 }, (_, i) => String(i).padStart(2, '0') + '😀界'.repeat(299)).join('')
          : 'é😀' + '界'.repeat(length - 3) + '尾';
        const { id: run_id } = saveFinishedRun(db, account, project, { players: ['claude'], replies: [original], mode: 'relay' });
        for (const call of [stdio, callRemote, callRuns]) {
          if (length === 5001) {
            const tail = await call('get_run_result', { run_id, player: 'claude', offset: 5000 });
            assert.equal(tail.player_replies[0].reply, '尾');
            assert.equal(tail.player_replies[0].next_offset, null);
          }
          for (const selector of [{}, { player: 'claude' }, { turn: 1 }, { sequence: 1 }]) {
            let full = '';
            let offset = 0;
            do {
              const data = selector.sequence
                ? await call('get_run_events', { run_id, ...selector, text_offset: offset })
                : await call('get_run_result', { run_id, ...selector, offset });
              const page = selector.sequence ? data.items[0] : selector.turn ? data.turns[0] :
                selector.player ? data.player_replies[0] : data;
              assert.doesNotMatch(page.reply, /^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/);
              const count = Array.from(page.reply).length;
              assert.ok(count > 0 && count <= 12_000);
              if (length <= 12_000 || call === stdio) assert.equal(count, Math.min(length - offset, 12_000));
              if (selector.sequence) assert.equal(page.reply_chars, length);
              full += page.reply;
              assert.equal(page.next_offset, offset + count === length ? null : offset + count);
              offset = page.next_offset;
            } while (offset !== null);
            assert.equal(full, original);
          }
        }
      }
    } finally {
      child.stdin.end();
      await closed;
    }

    ok('stdio, PRIVATE and RUNS reconstruct result, player, turn and event pages through 60,000 Unicode characters');

    // 1. Whole reply up to 12,000 characters returned in one call (both local and remote, no 8,192 truncation).
    const reply12k = makeNumberedReply(12_000);
    assert.equal(reply12k.length, 12_000);
    const solo12k = saveFinishedRun(db, account, project, { players: ['claude'], replies: [reply12k], mode: 'relay' });
    for (const [surface, call] of [['local', async (n, a) => callLocal(n, a)], ['remote', callRemote]]) {
      const whole = await call('get_run_result', { run_id: solo12k.id });
      assert.equal(whole.reply, reply12k, `${surface}: 12,000-char reply must return whole in one call`);
      assert.equal(whole.next_offset, null, `${surface}: 12,000-char reply must have null next_offset`);
      const byTurn = await call('get_run_result', { run_id: solo12k.id, turn: 1 });
      assert.equal(byTurn.turns[0].reply, reply12k, `${surface}: 12,000-char turn reply must return whole in one call`);
      assert.equal(byTurn.turns[0].next_offset, null);
      const byPlayer = await call('get_run_result', { run_id: solo12k.id, player: 'claude' });
      assert.equal(byPlayer.player_replies?.length, 1, `${surface}: solo player lookup must return the player reply`);
      assert.equal(byPlayer.player_replies[0].reply, reply12k);
      assert.equal(byPlayer.player_replies[0].next_offset, null);
    }

    // 2. 30,000-character reply paged to the end in ~12,000-char pages with zero gaps or overlaps.
    // Place a surrogate pair right across the 12,000 boundary (index 11,999..12,000).
    const beforePair = makeNumberedReply(11_999);
    const afterPair = makeNumberedReply(30_000 - 11_999 - 2);
    const reply30k = beforePair + '🐦' + afterPair;
    assert.equal(reply30k.length, 30_000);
    const multi30k = saveFinishedRun(db, account, project, {
      players: ['claude', 'codex'],
      replies: [reply30k, 'Short peer reply'],
      mode: 'fast',
      resultSequence: 1
    });

    for (const [surface, call] of [['local', async (n, a) => callLocal(n, a)], ['remote', callRemote]]) {
      // (a) Top-level run result paging
      let assembled = '';
      let offset = 0;
      let calls = 0;
      while (offset !== null) {
        const page = await call('get_run_result', { run_id: multi30k.id, offset });
        calls++;
        assert.ok(page.reply.length > 0, `${surface} top-level page ${calls} must be non-empty`);
        if (page.next_offset !== null) {
          assert.equal(page.next_offset, offset + Array.from(page.reply).length, `${surface} top-level next_offset must advance by exact reply length`);
        }
        assembled += page.reply;
        offset = page.next_offset;
      }
      assert.equal(calls, 3, `${surface}: 30,000-char reply should page in 3 calls of ~12,000 chars`);
      assert.equal(assembled, reply30k, `${surface}: reassembled top-level 30,000-char reply must have no gaps or overlaps`);

      // (b) Single-player paging
      assembled = '';
      offset = 0;
      calls = 0;
      while (offset !== null) {
        const page = await call('get_run_result', { run_id: multi30k.id, player: 'claude', offset });
        calls++;
        assert.equal(page.player_replies.length, 1);
        const entry = page.player_replies[0];
        if (entry.next_offset !== null) {
          assert.equal(entry.next_offset, offset + Array.from(entry.reply).length, `${surface} player next_offset must advance by exact reply length`);
        }
        assembled += entry.reply;
        offset = entry.next_offset;
      }
      assert.equal(calls, 3, `${surface}: 30,000-char player reply should page in 3 calls`);
      assert.equal(assembled, reply30k, `${surface}: reassembled player 30,000-char reply must have no gaps or overlaps`);

      // (c) Single-turn paging
      assembled = '';
      offset = 0;
      calls = 0;
      while (offset !== null) {
        const page = await call('get_run_result', { run_id: multi30k.id, turn: 1, offset });
        calls++;
        assert.equal(page.turns.length, 1);
        const entry = page.turns[0];
        if (entry.next_offset !== null) {
          assert.equal(entry.next_offset, offset + Array.from(entry.reply).length, `${surface} turn next_offset must advance by exact reply length`);
        }
        assembled += entry.reply;
        offset = entry.next_offset;
      }
      assert.equal(calls, 3, `${surface}: 30,000-char turn reply should page in 3 calls`);
      assert.equal(assembled, reply30k, `${surface}: reassembled turn 30,000-char reply must have no gaps or overlaps`);

      // 3. Offsets at and past the end return a valid result (empty reply, null next_offset), never an error.
      for (const edgeOffset of [reply30k.length, reply30k.length + 1, reply30k.length + 50_000, Number.MAX_SAFE_INTEGER]) {
        const topEdge = await call('get_run_result', { run_id: multi30k.id, offset: edgeOffset });
        assert.equal(topEdge.reply, '', `${surface}: top-level offset ${edgeOffset} must return empty string`);
        assert.equal(topEdge.next_offset, null);

        const playerEdge = await call('get_run_result', { run_id: multi30k.id, player: 'claude', offset: edgeOffset });
        assert.equal(playerEdge.player_replies[0].reply, '', `${surface}: player offset ${edgeOffset} must return empty string`);
        assert.equal(playerEdge.player_replies[0].next_offset, null);

        const turnEdge = await call('get_run_result', { run_id: multi30k.id, turn: 1, offset: edgeOffset });
        assert.equal(turnEdge.turns[0].reply, '', `${surface}: turn offset ${edgeOffset} must return empty string`);
        assert.equal(turnEdge.turns[0].next_offset, null);
      }
    }

    // 4. Original 15 Dec case: three replies of 5,500-6,100 chars read past offset 5,000 over remote connector.
    const threeTexts = [
      makeNumberedReply(5500, 'Claude: '),
      makeNumberedReply(5800, 'Codex: '),
      makeNumberedReply(6100, 'Gemini: ')
    ];
    const threeRun = saveFinishedRun(db, account, project, {
      players: ['claude', 'codex', 'gemini'],
      replies: threeTexts,
      mode: 'fast',
      closer: false
    });
    const overview = await callRemote('get_run_result', { run_id: threeRun.id });
    assert.equal(overview.turns.length, 3);
    assert.equal(overview.player_replies.length, 3);
    for (let i = 0; i < 3; i++) {
      const playerId = ['claude', 'codex', 'gemini'][i];
      // Reading each player/turn in one call returns the entire 5,500-6,100 char reply.
      const wholePlayer = await callRemote('get_run_result', { run_id: threeRun.id, player: playerId });
      assert.equal(wholePlayer.player_replies[0].reply, threeTexts[i]);
      assert.equal(wholePlayer.player_replies[0].next_offset, null);
      const wholeTurn = await callRemote('get_run_result', { run_id: threeRun.id, turn: i + 1 });
      assert.equal(wholeTurn.turns[0].reply, threeTexts[i]);
      assert.equal(wholeTurn.turns[0].next_offset, null);
      // Reading explicitly past offset 5,000 returns the last 500-1,100 chars cleanly with no error.
      const tailPlayer = await callRemote('get_run_result', { run_id: threeRun.id, player: playerId, offset: 5000 });
      assert.equal(tailPlayer.player_replies[0].reply, threeTexts[i].slice(5000));
      assert.equal(tailPlayer.player_replies[0].next_offset, null);
      const tailTurn = await callRemote('get_run_result', { run_id: threeRun.id, turn: i + 1, offset: 5000 });
      assert.equal(tailTurn.turns[0].reply, threeTexts[i].slice(5000));
      assert.equal(tailTurn.turns[0].next_offset, null);
      // Paging from overview's next_offset reassembles the exact reply with no gaps or overlaps.
      let full = overview.turns[i].reply;
      let next = overview.turns[i].next_offset;
      while (next !== null) {
        const page = await callRemote('get_run_result', { run_id: threeRun.id, turn: i + 1, offset: next });
        full += page.turns[0].reply;
        next = page.turns[0].next_offset;
      }
      assert.equal(full, threeTexts[i]);
    }

    // 5. Heavily escaped 30,000-char reply over remote still stays under 40,000 per call and reassembles cleanly,
    // and remote spar_get_run (summarize) also stays under 40,000.
    const escaped30k = ('\\"\\\\\n' + 'x').repeat(5000);
    assert.equal(escaped30k.length, 30_000);
    const escapedRun = saveFinishedRun(db, account, project, { players: ['claude'], replies: [escaped30k], mode: 'relay' });
    const summary = await callRemote('get_run', { run_id: escapedRun.id });
    assert.ok(summary.result.reply.length > 0 && summary.result.next_offset === summary.result.reply.length);
    assert.match(summary.next, /spar_get_run_result with offset set to next_offset/);
    let escapedFull = '';
    let escapedOffset = 0;
    while (escapedOffset !== null) {
      const page = await callRemote('get_run_result', { run_id: escapedRun.id, turn: 1, offset: escapedOffset });
      escapedFull += page.turns[0].reply;
      escapedOffset = page.turns[0].next_offset;
    }
    assert.equal(escapedFull, escaped30k);

    // 6. Synced run from another device also pages 30,000-char replies cleanly and handles end offsets.
    const syncedRun = saveFinishedRun(db, account, project, {
      players: ['claude', 'codex'],
      replies: [reply30k, 'Synced peer reply'],
      mode: 'relay',
      synced: true
    });
    for (const call of [callLocal, callRemote, callRuns]) {
      // RUNS has no archive grant, so it cannot count held conversations.
      const count = call === callRuns ? '0 held conversations.' : '1 held conversation.';
      await call('get_run_result', { run_id: syncedRun.id, turn: 1, offset: 0 }, count);
    }
    assert.ok(release(db, syncedRun.id).released > 0);
    let syncedFull = '';
    let syncedOffset = 0;
    let syncedCalls = 0;
    while (syncedOffset !== null) {
      const page = await callRemote('get_run_result', { run_id: syncedRun.id, turn: 1, offset: syncedOffset });
      syncedCalls++;
      syncedFull += page.turns[0].reply;
      syncedOffset = page.turns[0].next_offset;
    }
    assert.equal(syncedCalls, 3);
    assert.equal(syncedFull, reply30k);
    const syncedPast = await callRemote('get_run_result', { run_id: syncedRun.id, turn: 1, offset: reply30k.length + 100 });
    assert.equal(syncedPast.turns[0].reply, '');
    assert.equal(syncedPast.turns[0].next_offset, null);

    // 7. The 8,192 cap is lifted only for reply fields of spar_get_run_result and spar_get_run.
    // Every other string, and every string of any other tool, is still cut at 8,192.
    const long = 'y'.repeat(12_000);
    const through = (name, result) => {
      const tools = new Map([[name, { inputSchema: { required: [], properties: {} }, run: () => result }]]);
      return JSON.parse(callTool(tools, { name, arguments: {} }).content[0].text);
    };
    const paged = through('spar_get_run_result', { reply: long, label: long, turns: [{ reply: long, next: long }] });
    assert.equal(paged.reply.length, 12_000, 'spar_get_run_result keeps a whole reply field');
    assert.equal(paged.turns[0].reply.length, 12_000, 'spar_get_run_result keeps a whole turn reply');
    assert.equal(paged.label.length, 8192, 'spar_get_run_result still cuts a non-reply string');
    assert.equal(paged.turns[0].next.length, 8192, 'spar_get_run_result still cuts a non-reply string in a turn');
    const summary7 = through('spar_get_run', { result: { reply: long }, next: long });
    assert.equal(summary7.result.reply.length, 12_000, 'spar_get_run keeps a whole reply field');
    assert.equal(summary7.next.length, 8192, 'spar_get_run still cuts a non-reply string');
    // The other run tools return paged reply fields too (their paging would leave a gap if cut), but only reply fields.
    for (const name of ['spar_get_run_events', 'spar_run', 'spar_start_run', 'spar_consult']) {
      assert.equal(through(name, { items: [{ reply: long, text: long }] }).items[0].reply.length, 12_000, `${name} keeps a whole reply field`);
      assert.equal(through(name, { items: [{ reply: long, text: long }] }).items[0].text.length, 8192, `${name} still cuts a non-reply string`);
    }
    // A tool with no paged replies is cut everywhere, including a field named reply.
    assert.equal(through('spar_list_projects', { reply: long, text: long }).reply.length, 8192);
    assert.equal(through('spar_list_projects', { reply: long, text: long }).text.length, 8192);

    ok('spar_get_run_result returns whole replies up to 12,000 chars, pages 30,000-char replies with no gaps or overlaps, and handles offsets at and past the end');
  } finally {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
};

if (require.main === module) {
  module.exports(message => console.log('ok:', message)).catch(error => {
    console.error(error);
    process.exit(1);
  });
}
