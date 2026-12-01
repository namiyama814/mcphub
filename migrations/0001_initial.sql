PRAGMA foreign_keys = ON;
CREATE TABLE owners (id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE);
INSERT INTO owners VALUES ('admin', 'configured-admin');
CREATE TABLE servers (
 id TEXT PRIMARY KEY, owner_id TEXT NOT NULL REFERENCES owners(id), namespace TEXT NOT NULL UNIQUE,
 name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', url TEXT NOT NULL, transport TEXT NOT NULL DEFAULT 'auto',
 auth_type TEXT NOT NULL DEFAULT 'none', secret TEXT, enabled INTEGER NOT NULL DEFAULT 1,
 status TEXT NOT NULL DEFAULT 'unknown', last_error TEXT, checked_at INTEGER, catalog_at INTEGER,
 revision INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL
);
CREATE TABLE catalog (
 id TEXT PRIMARY KEY, owner_id TEXT NOT NULL REFERENCES owners(id), server_id TEXT NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
 kind TEXT NOT NULL CHECK(kind IN ('tool','resource','template','prompt')), original_name TEXT NOT NULL,
 public_name TEXT NOT NULL, definition TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1,
 present INTEGER NOT NULL DEFAULT 1, UNIQUE(server_id,kind,original_name), UNIQUE(kind,public_name)
);
CREATE TABLE gateway_groups (
 id TEXT PRIMARY KEY, owner_id TEXT NOT NULL REFERENCES owners(id), name TEXT NOT NULL,
 description TEXT NOT NULL DEFAULT '', slug TEXT NOT NULL UNIQUE, enabled INTEGER NOT NULL DEFAULT 1,
 revision INTEGER NOT NULL DEFAULT 1
);
INSERT INTO gateway_groups VALUES ('default','admin','すべてのツール','','',1,1);
CREATE TABLE group_servers (
 group_id TEXT NOT NULL REFERENCES gateway_groups(id) ON DELETE CASCADE,
 server_id TEXT NOT NULL REFERENCES servers(id) ON DELETE CASCADE, PRIMARY KEY(group_id,server_id)
);
CREATE TABLE group_tools (
 group_id TEXT NOT NULL REFERENCES gateway_groups(id) ON DELETE CASCADE,
 tool_id TEXT NOT NULL REFERENCES catalog(id) ON DELETE CASCADE, PRIMARY KEY(group_id,tool_id)
);
CREATE TABLE access_tokens (
 id TEXT PRIMARY KEY, owner_id TEXT NOT NULL REFERENCES owners(id), name TEXT NOT NULL, hash TEXT NOT NULL UNIQUE,
 prefix TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'bearer', client_id TEXT, grant_id TEXT,
 resource TEXT, expires_at INTEGER, revoked_at INTEGER, created_at INTEGER NOT NULL, last_used_at INTEGER
);
CREATE TABLE token_groups (
 token_id TEXT NOT NULL REFERENCES access_tokens(id) ON DELETE CASCADE,
 group_id TEXT NOT NULL REFERENCES gateway_groups(id) ON DELETE CASCADE, PRIMARY KEY(token_id,group_id)
);
CREATE TABLE oauth_clients (
 id TEXT PRIMARY KEY, metadata TEXT NOT NULL, created_at INTEGER NOT NULL
);
CREATE TABLE oauth_grants (
 id TEXT PRIMARY KEY, owner_id TEXT NOT NULL REFERENCES owners(id), client_id TEXT NOT NULL,
 group_ids TEXT NOT NULL, resource TEXT NOT NULL, refresh_hash TEXT UNIQUE,
 expires_at INTEGER NOT NULL, revoked_at INTEGER, created_at INTEGER NOT NULL
);
CREATE TABLE oauth_codes (
 hash TEXT PRIMARY KEY, grant_id TEXT NOT NULL REFERENCES oauth_grants(id) ON DELETE CASCADE,
 redirect_uri TEXT NOT NULL, challenge TEXT NOT NULL, expires_at INTEGER NOT NULL
);
CREATE TABLE oauth_pending (
 id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, server_id TEXT NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
 state_hash TEXT NOT NULL UNIQUE, browser_hash TEXT NOT NULL, expires_at INTEGER NOT NULL
);
CREATE TABLE consent_requests (
 id TEXT PRIMARY KEY, body TEXT NOT NULL, expires_at INTEGER NOT NULL
);
CREATE TABLE execution_logs (
 id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, occurred_at INTEGER NOT NULL,
 request_id TEXT NOT NULL, credential_id TEXT NOT NULL, group_id TEXT NOT NULL, group_name TEXT NOT NULL,
 server_id TEXT NOT NULL, server_name TEXT NOT NULL, tool_name TEXT NOT NULL,
 status TEXT NOT NULL, duration_ms INTEGER NOT NULL, error_code TEXT, error_message TEXT
);
CREATE INDEX logs_time ON execution_logs(owner_id,occurred_at DESC,id);
CREATE INDEX logs_server ON execution_logs(server_id,occurred_at DESC);
CREATE INDEX logs_tool ON execution_logs(tool_name,occurred_at DESC);
CREATE TABLE settings (owner_id TEXT PRIMARY KEY, retention_days INTEGER NOT NULL DEFAULT 30);
INSERT INTO settings VALUES ('admin',30);
CREATE TABLE rate_limits (key TEXT PRIMARY KEY, count INTEGER NOT NULL, expires_at INTEGER NOT NULL);
CREATE TABLE catalog_revision (id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL);
INSERT INTO catalog_revision VALUES (1,1);
CREATE TABLE refresh_history (hash TEXT PRIMARY KEY, grant_id TEXT NOT NULL REFERENCES oauth_grants(id) ON DELETE CASCADE);
CREATE TABLE tool_stats (tool_name TEXT PRIMARY KEY, executions INTEGER NOT NULL DEFAULT 0, errors INTEGER NOT NULL DEFAULT 0, last_executed_at INTEGER);
