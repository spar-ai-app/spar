'use strict';

const assert = require('node:assert/strict');

require('./remote-reads.cjs')(async ({ db, duringWrites, call, text, success, gated, ready, release, clients, race, quarantine, grant, project, conversation, setupFiles }) => {
  const { account, cases, file } = setupFiles();
  const other = new (require('node:sqlite').DatabaseSync)(file);
  const during = duringWrites(other, cases);
  try {
    const message = project + '-message';
    const edit = other.prepare('UPDATE messages SET content = ? WHERE id = ?');
    const fresh = await during('get_messages', () => {
      edit.run('Removed', message);
      quarantine.release(other, conversation);
    }, true);
    assert.equal(success(fresh).items[0].content, 'Removed');
    assert.doesNotMatch(text(fresh), /Moon Orchard/);
    const heldPage = await during('get_messages', () => {
      other.prepare('DELETE FROM history_trust WHERE message_id = ?').run(message);
    }, true);
    assert.ok(success(heldPage).items.every(row => row.message_id !== message));
    const titles = await during('list_conversations', () => quarantine.hold(other, conversation), true);
    assert.deepEqual(success(titles).items, []);
    quarantine.release(other, conversation);
    const changed = async (name, change) => success(await race(name, cases[name], change));
    const page = await changed('get_messages', () => other.prepare('INSERT INTO local_only_messages VALUES (?)').run(message));
    assert.ok(page.items.every(row => row.message_id !== message));
    const memory = await changed('resume_context', () => {
      other.prepare("UPDATE memory_entries SET content = 'Lake Orchard' WHERE id = ?").run(project + '-memory');
    });
    assert.equal(memory.reference_material.memories[0].content, 'Lake Orchard');
    const state = await changed('get_working_state', () => {
      other.prepare("UPDATE checkpoints SET objective = 'Plan the lake' WHERE project_id = ?").run(project);
    });
    assert.equal(state.checkpoint.objective, 'Plan the lake');
    const list = await changed('list_project_files', () => other.exec('UPDATE project_files SET missing = 1'));
    assert.deepEqual(list.items, []);
    // A second edit during the retry must stop the reply.
    gated();
    const twice = call('get_memory', cases.get_memory);
    for (const value of ['Blue Orchard', 'Red Orchard']) {
      const child = await ready();
      // The first edit is the same length. Notes have no revision, so advance their update time.
      other.prepare('UPDATE memory_entries SET content = ?, updated_at = ? WHERE id = ?')
        .run(value, new Date().toISOString(), project + '-memory');
      release(child);
    }
    assert.equal(text(await twice), require('../../lib/hub/search-process').changed);
    const memories = await during('search_memory', () => {
      other.prepare("UPDATE memory_entries SET status = 'rejected' WHERE id = ?").run(project + '-memory');
    }, true);
    assert.deepEqual(success(memories).items, []);
    for (const change of [
      () => other.prepare('DELETE FROM access_grants WHERE provider_account_id = ?').run(account.id),
      () => { clients[0].revoked = true; }
    ]) {
      const result = await during('get_project', change);
      assert.equal(result.isError, true);
      assert.doesNotMatch(text(result), /orchard|timed out/i);
      grant(db, account.id, project);
    }
    clients[0].revoked = false;
  } finally { other.close(); }
});
