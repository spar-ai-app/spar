CREATE TABLE capture_state (
  account_id TEXT NOT NULL REFERENCES provider_accounts(id), path TEXT NOT NULL,
  size INTEGER NOT NULL, mtime TEXT NOT NULL, file_identity TEXT NOT NULL,
  offset INTEGER NOT NULL, partial BLOB NOT NULL, line_count INTEGER NOT NULL,
  PRIMARY KEY(account_id, path)
);
CREATE TABLE capture_mappings (
  account_id TEXT NOT NULL REFERENCES provider_accounts(id), folder TEXT NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(id), PRIMARY KEY(account_id, folder)
);
