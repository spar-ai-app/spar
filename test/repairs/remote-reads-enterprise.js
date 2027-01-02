'use strict';

const assert = require('node:assert/strict');

require('./remote-reads.cjs')(async ({ db, clients, call, race, snapshot, success, refuse, changed, quarantine, project, conversation }) => {
  const overview = await changed('enterprise_context', () => {
    db.prepare("UPDATE memory_entries SET content = 'Birch' WHERE id = ?").run(project + '-memory');
  });
  assert.equal(overview.memory[0].content, 'Birch');
  const renamed = await changed('enterprise_context', () =>
    db.prepare("UPDATE projects SET name = 'Birch' WHERE id = ?").run(project));
  assert.equal(renamed.projects[0].name, 'Birch');
  const checkpoint = await changed('enterprise_context', () =>
    db.prepare("UPDATE checkpoints SET objective = 'Lake' WHERE project_id = ?").run(project));
  assert.equal(checkpoint.projects[0].checkpoint.objective, 'Lake');
  for (const change of [
    "UPDATE memory_entries SET content = 'Alder' WHERE project_id = 'fake-orchard'",
    "UPDATE memory_entries SET updated_at = '2024-01-01' WHERE project_id = 'fake-orchard'",
    "UPDATE memory_entries SET status = 'rejected' WHERE project_id = 'fake-orchard'",
    "UPDATE projects SET name = 'Alder' WHERE id = 'fake-orchard'",
    "UPDATE checkpoints SET objective = 'Reed' WHERE project_id = 'fake-orchard'",
    "UPDATE checkpoints SET created_at = '2024-01-01' WHERE project_id = 'fake-orchard'",
    "UPDATE checkpoints SET created_by_account_id = (SELECT id FROM provider_accounts WHERE label = 'Hill') WHERE project_id = 'fake-orchard'",
    "DELETE FROM checkpoints WHERE project_id = 'fake-orchard'"
  ]) await refuse('enterprise_context', () => db.exec(change));
  await refuse('enterprise_context', () => {
    db.exec("UPDATE conversations SET title = 'Renamed' WHERE id = 'fake-orchard-chat'");
    quarantine.release(db, conversation);
  });
  const hidden = await changed('enterprise_context', () => quarantine.hold(db, conversation));
  assert.deepEqual(hidden.recent, []);
  quarantine.release(db, conversation);
  assert.equal(success(await call('enterprise_context')).recent.length, 1);
  db.exec(`INSERT INTO messages (id, segment_id, position, role, content, created_at)
    VALUES ('older', 'fake-orchard-segment', 1, 'user', 'Old', '2000-01-01');
    INSERT INTO history_trust VALUES ('older', 'synthetic', 'released')`);
  const same = success(await race('enterprise_context', {}, () => db.exec("DELETE FROM messages WHERE id = 'older'")));
  assert.equal(same.as_of, snapshot());
  assert.equal(same.projects[0].chats, 1);
  // A later private save proves activity but only the creating save proves the title.
  db.exec("INSERT INTO conversations VALUES ('saved','fake-orchard','Saved title','2020-01-01','2020-01-01')");
  db.prepare("INSERT INTO conversation_segments VALUES ('app','saved',?,'app',NULL,'spar-app','2020-01-01',NULL)").run(clients[0].id);
  quarantine.markSaved(db, 'app', clients[0].id);
  db.exec(`INSERT INTO messages (id, segment_id, position, role, content, created_at) VALUES
    ('original','app',0,'user','First','2020-01-01'), ('later','app',1,'user','Last','2021-01-01');
    UPDATE history_revision SET capture_run = 'app', revision = 'app-title:first' WHERE message_id = 'original';
    UPDATE history_revision SET capture_run = 'app' WHERE message_id = 'later'`);
  const title = report => report.recent.find(row => row.conversation_id === 'saved')?.title;
  assert.equal(title(success(await call('enterprise_context'))), 'Saved title');
  // Importing even a different message disqualifies a private creating save.
  db.exec(`INSERT INTO messages (id, segment_id, position, role, content, created_at)
    VALUES ('other','app',4,'user','Other','2017-01-01')`);
  const imported = await changed('enterprise_context', () =>
    db.exec("INSERT INTO import_keys VALUES ('message','outside','other')"));
  assert.match(title(imported), /title held/);
  db.exec("DELETE FROM import_keys WHERE source_id = 'outside'");
  const sibling = await changed('enterprise_context', () => db.prepare(
    "INSERT INTO conversation_segments VALUES ('sibling','saved',?,'sibling',NULL,NULL,'2021-01-01',NULL)").run(clients[1].id));
  assert.match(title(sibling), /title held/);
  db.exec("DELETE FROM conversation_segments WHERE id = 'sibling'");
  const removed = await changed('enterprise_context', () => db.exec("DELETE FROM messages WHERE id = 'original'"));
  assert.match(title(removed), /title held/);
  // The newest release is local. The older shared proof belongs to a different segment.
  db.prepare("INSERT INTO conversation_segments VALUES ('public','saved',?,'public',NULL,NULL,'2019-01-01',NULL)").run(clients[1].id);
  db.exec(`INSERT INTO messages (id, segment_id, position, role, content, created_at) VALUES
    ('local','app',2,'user','Local','2022-01-01'), ('shared','public',3,'user','Shared','2019-01-01');
    UPDATE history_revision SET capture_run = 'app' WHERE message_id = 'local';
    INSERT INTO history_trust VALUES ('local','synthetic','released'), ('shared','synthetic','released');
    INSERT INTO local_only_messages VALUES ('local')`);
  assert.equal(title(success(await call('enterprise_context'))), 'Saved title');
  // Even a released own save must be shared to be readable remotely.
  const checks = require('../../lib/remote/read-check');
  const reader = clients[0].id;
  const activity = checks.evidence(db, reader);
  activity.titles.set('saved', 'shared');
  activity.dates({ id: 'saved' }, 'overview');
  assert.deepEqual(activity.extra.witnesses, [['later', 'activity'], ['shared', 'title']]);
  assert.deepEqual(activity.extra.segments, ['public']);
  assert.equal(success(await call('enterprise_context')).recent.find(row => row.conversation_id === 'saved').date, '2021-01-01');
  for (const id of ['local', 'later', 'missing']) {
    assert.throws(() => checks.capture(db, reader, 'enterprise_context', {}, { witnesses: [[id, 'title']] }),
      { message: require('../../lib/hub/search-process').changed }, id);
  }
  const withdrawn = await changed('enterprise_context', () => db.exec("DELETE FROM history_trust WHERE message_id = 'shared'"));
  assert.match(title(withdrawn), /title held/);
  db.exec("DELETE FROM history_trust WHERE message_id = 'local'");
  const lost = await changed('enterprise_context', () => db.exec("DELETE FROM saved_by WHERE segment_id = 'app'"));
  assert.equal(title(lost), undefined);
});
