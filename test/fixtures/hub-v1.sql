CREATE TABLE IF NOT EXISTS migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
CREATE TABLE provider_accounts (
  id TEXT PRIMARY KEY, provider TEXT NOT NULL, label TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL
);
CREATE TABLE projects (
  id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, instructions TEXT NOT NULL,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE conversations (
  id TEXT PRIMARY KEY, project_id TEXT REFERENCES projects(id), title TEXT NOT NULL,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE conversation_segments (
  id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL REFERENCES conversations(id),
  provider_account_id TEXT NOT NULL REFERENCES provider_accounts(id),
  native_id TEXT NOT NULL, native_title TEXT, imported_from TEXT, created_at TEXT NOT NULL,
  UNIQUE(provider_account_id, native_id)
);
CREATE TABLE messages (
  id TEXT PRIMARY KEY, segment_id TEXT NOT NULL REFERENCES conversation_segments(id),
  native_id TEXT, position INTEGER NOT NULL CHECK(position >= 0), role TEXT NOT NULL,
  content TEXT NOT NULL, model TEXT, created_at TEXT NOT NULL, raw_json TEXT,
  UNIQUE(segment_id, native_id)
);
CREATE UNIQUE INDEX message_position ON messages(segment_id, position) WHERE native_id IS NULL;
CREATE TABLE attachments (
  id TEXT PRIMARY KEY, message_id TEXT NOT NULL REFERENCES messages(id), name TEXT NOT NULL,
  kind TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('present','missing','inaccessible')), note TEXT, content BLOB
);
CREATE TABLE memory_entries (
  id TEXT PRIMARY KEY, scope TEXT NOT NULL CHECK(scope IN ('global','project','conversation','agent')),
  project_id TEXT REFERENCES projects(id), conversation_id TEXT REFERENCES conversations(id),
  kind TEXT NOT NULL CHECK(kind IN ('fact','preference','decision','observation','working')),
  status TEXT NOT NULL CHECK(status IN ('verified','pending','rejected')), content TEXT NOT NULL,
  source TEXT, source_message_id TEXT REFERENCES messages(id), supersedes_id TEXT REFERENCES memory_entries(id),
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  owner_account_id TEXT REFERENCES provider_accounts(id)
);
CREATE TABLE checkpoints (
  id TEXT PRIMARY KEY, conversation_id TEXT REFERENCES conversations(id), project_id TEXT NOT NULL REFERENCES projects(id),
  objective TEXT NOT NULL, completed TEXT NOT NULL, decisions TEXT NOT NULL, facts TEXT NOT NULL,
  open_issues TEXT NOT NULL, next_actions TEXT NOT NULL, files TEXT NOT NULL, source_refs TEXT NOT NULL,
  created_by_account_id TEXT NOT NULL REFERENCES provider_accounts(id), created_at TEXT NOT NULL
);
CREATE TABLE import_runs (
  id TEXT PRIMARY KEY, format TEXT NOT NULL, source_path TEXT NOT NULL, source_sha256 TEXT NOT NULL,
  started_at TEXT NOT NULL, finished_at TEXT, status TEXT NOT NULL, counts TEXT NOT NULL, problems TEXT NOT NULL
);
CREATE TABLE access_grants (
  provider_account_id TEXT NOT NULL REFERENCES provider_accounts(id),
  project_id TEXT REFERENCES projects(id), granted_at TEXT NOT NULL,
  UNIQUE(provider_account_id, project_id)
);
CREATE UNIQUE INDEX global_grant ON access_grants(provider_account_id) WHERE project_id IS NULL;
CREATE TABLE import_keys (
  type TEXT NOT NULL, source_id TEXT NOT NULL, local_id TEXT NOT NULL,
  PRIMARY KEY(type, source_id)
);
CREATE INDEX conversations_project ON conversations(project_id);
CREATE INDEX checkpoints_project ON checkpoints(project_id, conversation_id, created_at);
CREATE VIRTUAL TABLE messages_fts USING fts5(content, content='messages');
CREATE TRIGGER messages_insert AFTER INSERT ON messages BEGIN
  INSERT INTO messages_fts(rowid, content) VALUES (new.rowid, new.content);
END;
CREATE TRIGGER messages_delete AFTER DELETE ON messages BEGIN
  INSERT INTO messages_fts(messages_fts, rowid, content) VALUES ('delete', old.rowid, old.content);
END;
CREATE TRIGGER messages_update AFTER UPDATE OF content ON messages BEGIN
  INSERT INTO messages_fts(messages_fts, rowid, content) VALUES ('delete', old.rowid, old.content);
  INSERT INTO messages_fts(rowid, content) VALUES (new.rowid, new.content);
END;
CREATE VIRTUAL TABLE memory_entries_fts USING fts5(content, content='memory_entries');
CREATE TRIGGER memory_entries_insert AFTER INSERT ON memory_entries BEGIN
  INSERT INTO memory_entries_fts(rowid, content) VALUES (new.rowid, new.content);
END;
CREATE TRIGGER memory_entries_delete AFTER DELETE ON memory_entries BEGIN
  INSERT INTO memory_entries_fts(memory_entries_fts, rowid, content) VALUES ('delete', old.rowid, old.content);
END;
CREATE TRIGGER memory_entries_update AFTER UPDATE OF content ON memory_entries BEGIN
  INSERT INTO memory_entries_fts(memory_entries_fts, rowid, content) VALUES ('delete', old.rowid, old.content);
  INSERT INTO memory_entries_fts(rowid, content) VALUES (new.rowid, new.content);
END;
