import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

export type Db = DatabaseSync

// Append only. Never edit a migration that has shipped.
const migrations = [`
CREATE TABLE contacts (
  id TEXT PRIMARY KEY,
  phone TEXT,
  saved_name TEXT,
  push_name TEXT,
  alias TEXT
);

-- alternative ids (LID, imported names) -> the one id everything is stored under
CREATE TABLE id_map (
  alt_id TEXT PRIMARY KEY,
  id TEXT NOT NULL
);

CREATE TABLE conversations (
  id INTEGER PRIMARY KEY,
  provider TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  title TEXT,
  last_message_at INTEGER,
  UNIQUE (provider, chat_id)
);

CREATE TABLE messages (
  id INTEGER PRIMARY KEY,
  conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  provider_msg_id TEXT NOT NULL,
  sender_id TEXT,
  sender_name TEXT,
  direction TEXT NOT NULL,
  type TEXT NOT NULL,
  body TEXT,
  quoted_msg_id TEXT,
  sent_at INTEGER NOT NULL,
  status TEXT,
  edited_at INTEGER,
  deleted_at INTEGER,
  source TEXT NOT NULL,
  UNIQUE (conversation_id, provider_msg_id)
);
CREATE INDEX messages_conv_time ON messages(conversation_id, sent_at, id);
CREATE INDEX messages_time ON messages(sent_at, id);
CREATE INDEX messages_provider_id ON messages(provider_msg_id);

CREATE TABLE message_revisions (
  message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  body TEXT,
  replaced_at INTEGER NOT NULL
);

CREATE TABLE reactions (
  message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  sender_id TEXT NOT NULL,
  emoji TEXT NOT NULL,
  reacted_at INTEGER NOT NULL,
  PRIMARY KEY (message_id, sender_id)
);

CREATE TABLE receipts (
  message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  recipient_id TEXT NOT NULL,
  status TEXT NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (message_id, recipient_id)
);

CREATE TABLE media (
  message_id INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
  mime TEXT, size INTEGER, filename TEXT, seconds INTEGER,
  path TEXT
);

CREATE VIRTUAL TABLE messages_fts USING fts5(body, tokenize = 'unicode61 remove_diacritics 2');
CREATE TRIGGER messages_fts_insert AFTER INSERT ON messages WHEN new.body IS NOT NULL BEGIN
  INSERT INTO messages_fts (rowid, body) VALUES (new.id, new.body);
END;
CREATE TRIGGER messages_fts_update AFTER UPDATE OF body ON messages BEGIN
  DELETE FROM messages_fts WHERE rowid = old.id;
  INSERT INTO messages_fts (rowid, body) SELECT new.id, new.body WHERE new.body IS NOT NULL;
END;
CREATE TRIGGER messages_fts_delete AFTER DELETE ON messages BEGIN
  DELETE FROM messages_fts WHERE rowid = old.id;
END;

CREATE TABLE outbox (
  id INTEGER PRIMARY KEY,
  idempotency_key TEXT NOT NULL UNIQUE,
  conversation_id INTEGER NOT NULL REFERENCES conversations(id),
  body TEXT NOT NULL,
  requested_by TEXT NOT NULL,
  state TEXT NOT NULL,
  provider_msg_id TEXT,
  error TEXT,
  created_at INTEGER NOT NULL,
  confirmed_at INTEGER,
  sent_at INTEGER
);

CREATE TABLE send_rules (
  conversation_id INTEGER PRIMARY KEY REFERENCES conversations(id) ON DELETE CASCADE,
  rule TEXT NOT NULL CHECK (rule IN ('allow', 'block'))
);

CREATE TABLE tokens (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  hash TEXT NOT NULL UNIQUE,
  scopes TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER,
  last_used_at INTEGER
);

CREATE TABLE webhooks (
  id INTEGER PRIMARY KEY,
  url TEXT NOT NULL,
  secret TEXT NOT NULL,
  events TEXT NOT NULL,
  include_body INTEGER NOT NULL DEFAULT 0,
  last_event_id INTEGER NOT NULL DEFAULT 0,
  failures INTEGER NOT NULL DEFAULT 0,
  retry_at INTEGER NOT NULL DEFAULT 0,
  last_error TEXT
);

CREATE TABLE events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  type TEXT NOT NULL,
  at INTEGER NOT NULL,
  data TEXT NOT NULL
);

CREATE TABLE commands (id INTEGER PRIMARY KEY, name TEXT NOT NULL, at INTEGER NOT NULL);
CREATE TABLE state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE audit_log (id INTEGER PRIMARY KEY, at INTEGER NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL, target TEXT, result TEXT);
`, `
CREATE TABLE oauth_clients (id TEXT PRIMARY KEY, name TEXT NOT NULL, redirect_uris TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE oauth_codes (
  hash TEXT PRIMARY KEY, client_id TEXT NOT NULL, redirect_uri TEXT NOT NULL, challenge TEXT NOT NULL,
  scopes TEXT NOT NULL, expires_at INTEGER NOT NULL, grant_id TEXT
);
CREATE TABLE oauth_grants (
  id TEXT PRIMARY KEY, client_id TEXT NOT NULL, client_name TEXT NOT NULL, scopes TEXT NOT NULL,
  refresh_hash TEXT NOT NULL, created_at INTEGER NOT NULL, used_at INTEGER NOT NULL
);
ALTER TABLE tokens ADD COLUMN grant_id TEXT REFERENCES oauth_grants(id) ON DELETE CASCADE;
`]

export function openDb(path: string): Db {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const db = new DatabaseSync(path)
  db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON')
  tx(db, () => {
    const { user_version } = db.prepare('PRAGMA user_version').get() as { user_version: number }
    for (const sql of migrations.slice(user_version)) db.exec(sql)
    db.exec(`PRAGMA user_version = ${migrations.length}`)
  })
  return db
}

export function tx<T>(db: Db, work: () => T): T {
  if (db.isTransaction) return work()
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = work()
    db.exec('COMMIT')
    return result
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

export const all = <T>(db: Db, sql: string, ...params: any[]) => db.prepare(sql).all(...params) as T[]
export const one = <T>(db: Db, sql: string, ...params: any[]) => db.prepare(sql).get(...params) as T | undefined
export const run = (db: Db, sql: string, ...params: any[]) => db.prepare(sql).run(...params)

export const getState = (db: Db, key: string) => one<{ value: string }>(db, 'SELECT value FROM state WHERE key = ?', key)?.value

export const setState = (db: Db, key: string, value: string) =>
  run(db, 'INSERT INTO state (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value', key, value)

export function emit(db: Db, type: string, data: Record<string, unknown>) {
  run(db, 'INSERT INTO events (type, at, data) VALUES (?, ?, ?)', type, Date.now(), JSON.stringify(data))
}

export function audit(db: Db, actor: string, action: string, target = '', result = 'ok') {
  run(db, 'INSERT INTO audit_log (at, actor, action, target, result) VALUES (?, ?, ?, ?, ?)', Date.now(), actor, action, target, result)
}
