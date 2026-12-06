// Schema v5, owned by the core (D2): versioned SQL emitted as store.exec
// effects. One identical schema is applied to the account-registry store
// and to every per-account mailbox file. fts5 (external content) indexes
// subject/from/body_text for local search, maintained by triggers on
// messages (messages_fts_ai / _ad / _au) rather than by hand.
//
import { FTS_SCHEMA_SQL } from "./fts.generated";

// v2 adds accounts.setup_source (M2: which autodiscover strategy chose
// the profile). v3 (M3) adds the SMTP endpoint columns on accounts
// (smtp_host/smtp_port — the registry used to keep only the IMAP
// endpoint) plus the drafts and sent_messages tables. v4 (D13) adds the
// per-endpoint transport columns (socket_type, smtp_socket_type) so an
// account can record STARTTLS (the legacy tls boolean only expressed
// implicit TLS vs plaintext). v5 (D23) adds retention columns on messages:
// RFC 5322 identity, durability state and payload level. The v1 -> v5
// migrations are orchestrated by store/handler.ts (SchemaHandler): the DDL
// below is idempotent (IF NOT EXISTS), missing columns are added, then
// user_version is stamped.

export const SCHEMA_VERSION: i32 = 6;

/**
 * The account id as stored in the physical schema. The registry's in-memory
 * and ABI id stays numeric (store names remain `account:<n>`), but v6 stores
 * the id as TEXT so `messages.account_id` / `folders.account_id` are strings
 * and `folders.id = "<account>:<path>"` is unambiguous. The decimal form has no
 * colon, so it can never collide with the folder-id delimiter.
 */
export function accountKey(account: f64): string {
  return (<i64>account).toString();
}

/** `folders.id`: account text id, a colon, then the folder path. */
export function folderKey(account: f64, path: string): string {
  return accountKey(account) + ":" + path;
}

export const SCHEMA_V5: string = `PRAGMA user_version = 5;

CREATE TABLE IF NOT EXISTS accounts (
  id INTEGER PRIMARY KEY,
  address TEXT NOT NULL,
  host TEXT NOT NULL,
  port INTEGER NOT NULL DEFAULT 993,
  tls INTEGER NOT NULL DEFAULT 1,
  "user" TEXT NOT NULL,
  auth TEXT NOT NULL DEFAULT 'plain',
  password TEXT,
  setup_source TEXT,
  smtp_host TEXT,
  smtp_port INTEGER,
  socket_type TEXT,
  smtp_socket_type TEXT
);

CREATE TABLE IF NOT EXISTS folders (
  account INTEGER NOT NULL,
  path TEXT NOT NULL,
  name TEXT NOT NULL,
  delimiter TEXT,
  flags TEXT NOT NULL DEFAULT '[]',
  uidvalidity INTEGER,
  last_seen_uid INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (account, path)
);

CREATE TABLE IF NOT EXISTS messages (
  account INTEGER NOT NULL,
  folder TEXT NOT NULL,
  uid INTEGER NOT NULL,
  flags TEXT NOT NULL DEFAULT '[]',
  internaldate INTEGER,
  size INTEGER,
  headers TEXT,
  subject TEXT,
  fromaddr TEXT,
  toaddr TEXT,
  thread_key TEXT,
  body_text TEXT,
  body_html TEXT,
  attachments TEXT,
  raw TEXT,
  message_id TEXT,
  content_hash TEXT,
  durability TEXT NOT NULL DEFAULT 'local-only',
  payload_level INTEGER NOT NULL DEFAULT 3,
  PRIMARY KEY (account, folder, uid)
);

CREATE INDEX IF NOT EXISTS idx_messages_thread ON messages (thread_key);
CREATE INDEX IF NOT EXISTS idx_messages_folder ON messages (account, folder, uid);

-- The search index is rendered from the sure-store contract, not written here.
-- sqlite declares fts.sync = "triggers": the virtual table plus an
-- insert/delete/update trigger trio, because removing an external-content entry
-- needs the documented 'delete' command carrying the OLD column values — which
-- only a trigger has. A hand-rolled DELETE is invalid; it raises "database disk
-- image is malformed" for a rowid that is not yet indexed.
${FTS_SCHEMA_SQL}

CREATE TABLE IF NOT EXISTS drafts (
  id INTEGER PRIMARY KEY,
  account INTEGER NOT NULL,
  subject TEXT,
  fromaddr TEXT NOT NULL,
  toaddrs TEXT NOT NULL DEFAULT '[]',
  ccaddrs TEXT NOT NULL DEFAULT '[]',
  bccaddrs TEXT NOT NULL DEFAULT '[]',
  body_text TEXT,
  body_html TEXT,
  attachments TEXT NOT NULL DEFAULT '[]',
  in_reply_to TEXT,
  references_hdr TEXT,
  status TEXT NOT NULL DEFAULT 'draft',
  message_id TEXT,
  sent_at INTEGER,
  sent_folder TEXT,
  sent_uid INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_drafts_account ON drafts (account, status);

CREATE TABLE IF NOT EXISTS sent_messages (
  id INTEGER PRIMARY KEY,
  account INTEGER NOT NULL,
  message_id TEXT,
  envelope TEXT NOT NULL,
  subject TEXT,
  size INTEGER,
  queue_id TEXT,
  appended INTEGER NOT NULL DEFAULT 0,
  sent_folder TEXT,
  sent_uid INTEGER,
  sent_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sent_account ON sent_messages (account, sent_at);
`;

// ---------------------------------------------------------------------------
// Schema v6 — the normalized storage model from @shing.wong/sure-mail-model.
//
// messages is the logical message; message_locations is one mailbox copy.
// messages is deliberately NOT WITHOUT ROWID: the external-content FTS table
// and its triggers use rowid.
// ---------------------------------------------------------------------------

export const SCHEMA_V6_TABLES: string = `
CREATE TABLE IF NOT EXISTS accounts (
  id TEXT PRIMARY KEY,
  address TEXT NOT NULL,
  host TEXT NOT NULL,
  port INTEGER NOT NULL DEFAULT 993,
  tls INTEGER NOT NULL DEFAULT 1,
  "user" TEXT NOT NULL,
  auth TEXT NOT NULL DEFAULT 'plain',
  password TEXT,
  setup_source TEXT,
  smtp_host TEXT,
  smtp_port INTEGER,
  socket_type TEXT,
  smtp_socket_type TEXT
);

CREATE TABLE IF NOT EXISTS folders (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  path TEXT NOT NULL,
  name TEXT NOT NULL,
  delimiter TEXT,
  flags TEXT NOT NULL DEFAULT '[]',
  uidvalidity INTEGER,
  last_seen_uid INTEGER NOT NULL DEFAULT 0,
  UNIQUE(account_id, path)
);

CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  message_id TEXT,
  content_hash TEXT,
  identity_kind TEXT NOT NULL,
  in_reply_to TEXT,
  references_hdr TEXT,
  headers TEXT NOT NULL DEFAULT '{}',
  subject TEXT,
  fromaddr TEXT,
  toaddr TEXT,
  ccaddr TEXT,
  bccaddr TEXT,
  reply_to TEXT,
  body_text TEXT,
  body_html TEXT,
  attachments TEXT NOT NULL DEFAULT '[]',
  raw TEXT,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS message_locations (
  id TEXT PRIMARY KEY,
  message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  account_id TEXT NOT NULL,
  folder_id TEXT NOT NULL REFERENCES folders(id),
  uid INTEGER NOT NULL,
  uidvalidity INTEGER NOT NULL,
  internaldate INTEGER,
  size INTEGER,
  flags TEXT NOT NULL DEFAULT '[]',
  durability TEXT NOT NULL DEFAULT 'local-only',
  payload_level INTEGER NOT NULL DEFAULT 3,
  source TEXT,
  UNIQUE(account_id, folder_id, uid, uidvalidity)
);

CREATE TABLE IF NOT EXISTS threads (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  root_message_id TEXT,
  subject TEXT,
  first_date INTEGER,
  last_date INTEGER,
  unread_count INTEGER NOT NULL DEFAULT 0,
  flagged_count INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS drafts (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  mode TEXT NOT NULL DEFAULT 'new',
  in_reply_to TEXT,
  references_hdr TEXT,
  subject TEXT,
  fromaddr TEXT NOT NULL,
  toaddrs TEXT NOT NULL DEFAULT '[]',
  ccaddrs TEXT NOT NULL DEFAULT '[]',
  bccaddrs TEXT NOT NULL DEFAULT '[]',
  body_text TEXT,
  attachments TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'draft',
  sent_message_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS sent_messages (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  draft_id TEXT,
  message_id TEXT,
  envelope TEXT NOT NULL,
  subject TEXT,
  size INTEGER,
  queue_id TEXT,
  appended INTEGER NOT NULL DEFAULT 0,
  sent_folder TEXT,
  sent_uid INTEGER,
  sent_at INTEGER NOT NULL
);
`;

export const SCHEMA_V6_INDEXES: string = `
CREATE UNIQUE INDEX IF NOT EXISTS ux_messages_id ON messages(id);
CREATE INDEX IF NOT EXISTS ix_messages_account_thread ON messages(account_id, thread_id);
CREATE INDEX IF NOT EXISTS ix_messages_account_message_id ON messages(account_id, message_id);
CREATE INDEX IF NOT EXISTS ix_messages_account_content_hash ON messages(account_id, content_hash);
CREATE UNIQUE INDEX IF NOT EXISTS ux_locations_uid
  ON message_locations(account_id, folder_id, uid, uidvalidity);
CREATE INDEX IF NOT EXISTS ix_locations_message ON message_locations(message_id);
CREATE INDEX IF NOT EXISTS ix_locations_folder_date
  ON message_locations(account_id, folder_id, internaldate DESC, uid DESC);
CREATE INDEX IF NOT EXISTS ix_threads_account_last ON threads(account_id, last_date DESC);
CREATE UNIQUE INDEX IF NOT EXISTS ux_folders_account_path ON folders(account_id, path);
`;

/**
 * Deleting the last copy leaves no reason for the logical message. The message
 * delete fires the FTS delete trigger, so the index cannot go stale.
 */
export const SCHEMA_V6_TRIGGERS: string = `
CREATE TRIGGER IF NOT EXISTS message_locations_orphan
AFTER DELETE ON message_locations
BEGIN
  DELETE FROM messages
   WHERE id = old.message_id
     AND NOT EXISTS (
       SELECT 1 FROM message_locations WHERE message_id = old.message_id
     );
END;
`;

export const SCHEMA_V6: string =
  `PRAGMA user_version = 6;\n` +
  SCHEMA_V6_TABLES +
  SCHEMA_V6_INDEXES +
  SCHEMA_V6_TRIGGERS +
  FTS_SCHEMA_SQL;

/** Read the schema stamp without relying on PRAGMA row support in the host. */
export const READ_USER_VERSION: string = "SELECT user_version FROM pragma_user_version";

/** v5 -> v6 detection: the account_id column only exists after the swap. */
export const HAS_V6_MESSAGES: string =
  "SELECT name FROM pragma_table_info('messages') WHERE name = 'account_id'";

/**
 * The swap runs with foreign keys off. The handler opens the transaction, runs
 * the swap, asserts `SELECT * FROM pragma_foreign_key_check` is empty, then
 * commits. `PRAGMA foreign_keys` is a no-op inside a transaction, so it must be
 * set before BEGIN and restored after COMMIT.
 */
export const MIGRATE_V6_BEGIN: string = "PRAGMA foreign_keys = OFF; BEGIN;";

export const MIGRATE_V6_SWAP: string = `
DROP TRIGGER IF EXISTS messages_fts_ai;
DROP TRIGGER IF EXISTS messages_fts_ad;
DROP TRIGGER IF EXISTS messages_fts_au;
DROP TABLE IF EXISTS messages_fts;

DROP TABLE IF EXISTS _v5_accounts;
DROP TABLE IF EXISTS _v5_folders;
DROP TABLE IF EXISTS _v5_messages;
DROP TABLE IF EXISTS _v5_drafts;
DROP TABLE IF EXISTS _v5_sent_messages;

ALTER TABLE accounts RENAME TO _v5_accounts;
ALTER TABLE folders RENAME TO _v5_folders;
ALTER TABLE messages RENAME TO _v5_messages;
ALTER TABLE drafts RENAME TO _v5_drafts;
ALTER TABLE sent_messages RENAME TO _v5_sent_messages;

${SCHEMA_V6_TABLES}

CREATE TEMP TABLE _v6_map AS
SELECT
  m.account AS account,
  m.folder AS folder,
  m.uid AS uid,
  m.flags AS flags,
  m.internaldate AS internaldate,
  m.size AS size,
  m.headers AS headers,
  m.subject AS subject,
  m.fromaddr AS fromaddr,
  m.toaddr AS toaddr,
  m.thread_key AS thread_key,
  m.body_text AS body_text,
  m.body_html AS body_html,
  m.attachments AS attachments,
  m.raw AS raw,
  m.rfc_id AS rfc_id,
  m.content_hash AS content_hash,
  m.durability AS durability,
  m.payload_level AS payload_level,
  COALESCE((SELECT f.uidvalidity FROM _v5_folders f
             WHERE f.account = m.account AND f.path = m.folder), 0) AS uidvalidity,
  CASE
    WHEN m.rfc_id IS NOT NULL AND m.rfc_id <> ''
      THEN CAST(m.account AS TEXT) || ':' || lower(m.rfc_id)
    WHEN m.content_hash IS NOT NULL AND trim(m.content_hash) <> ''
      THEN CAST(m.account AS TEXT) || ':content:' || trim(m.content_hash)
    ELSE CAST(m.account AS TEXT) || ':location:' || m.folder || ':' ||
         COALESCE((SELECT f.uidvalidity FROM _v5_folders f
                   WHERE f.account = m.account AND f.path = m.folder), 0) || ':' || m.uid
  END AS message_id,
  CASE
    WHEN m.rfc_id IS NOT NULL AND m.rfc_id <> '' THEN 'message-id'
    WHEN m.content_hash IS NOT NULL AND trim(m.content_hash) <> '' THEN 'content-hash'
    ELSE 'location'
  END AS identity_kind
FROM (
  SELECT *,
    COALESCE(
      NULLIF(trim(message_id, ' <>'), ''),
      NULLIF(trim(json_extract(CASE WHEN json_valid(headers) THEN headers END, '$.messageId'), ' <>'), '')
    ) AS rfc_id
  FROM _v5_messages
) m;

CREATE TEMP TABLE _v6_map2 AS
SELECT *,
  CAST(account AS TEXT) || ':' ||
    COALESCE(NULLIF(thread_key, ''), message_id) AS thread_id
FROM _v6_map;

INSERT INTO accounts (id, address, host, port, tls, "user", auth, password,
                      setup_source, smtp_host, smtp_port, socket_type, smtp_socket_type)
SELECT CAST(id AS TEXT), address, host, port, tls, "user", auth, password,
       setup_source, smtp_host, smtp_port, socket_type, smtp_socket_type
FROM _v5_accounts;

INSERT INTO folders (id, account_id, path, name, delimiter, flags, uidvalidity, last_seen_uid)
SELECT CAST(account AS TEXT) || ':' || path, CAST(account AS TEXT), path, name, delimiter,
       flags, uidvalidity, last_seen_uid
FROM _v5_folders;

INSERT OR IGNORE INTO messages
  (id, account_id, thread_id, message_id, content_hash, identity_kind,
   in_reply_to, references_hdr, headers, subject, fromaddr, toaddr, ccaddr, bccaddr,
   reply_to, body_text, body_html, attachments, raw, created_at)
SELECT
  message_id,
  CAST(account AS TEXT),
  thread_id,
  NULLIF(lower(rfc_id), ''),
  NULLIF(trim(content_hash), ''),
  identity_kind,
  CASE WHEN json_valid(headers) THEN json_extract(headers, '$.inReplyTo') END,
  CASE WHEN json_valid(headers) THEN json_extract(headers, '$.references') END,
  COALESCE(headers, '{}'),
  subject, fromaddr, toaddr, NULL, NULL, NULL,
  body_text, body_html, COALESCE(attachments, '[]'), raw,
  COALESCE(internaldate, 0)
FROM _v6_map2
GROUP BY message_id;

INSERT OR IGNORE INTO message_locations
  (id, message_id, account_id, folder_id, uid, uidvalidity, internaldate, size,
   flags, durability, payload_level, source)
SELECT
  CAST(account AS TEXT) || ':' || folder || ':' || uidvalidity || ':' || uid,
  message_id,
  CAST(account AS TEXT),
  CAST(account AS TEXT) || ':' || folder,
  uid, uidvalidity, internaldate, size,
  COALESCE(flags, '[]'), COALESCE(durability, 'local-only'),
  COALESCE(payload_level, 3), 'imap'
FROM _v6_map2;

INSERT OR IGNORE INTO threads
  (id, account_id, root_message_id, subject, first_date, last_date, unread_count, flagged_count)
SELECT
  m.thread_id,
  m.account_id,
  substr(m.thread_id, length(m.account_id) + 2),
  (SELECT m2.subject FROM messages m2 WHERE m2.thread_id = m.thread_id
    ORDER BY m2.created_at LIMIT 1),
  MIN(l.internaldate),
  MAX(l.internaldate),
  SUM(CASE WHEN l.flags NOT LIKE '%\\Seen%' THEN 1 ELSE 0 END),
  SUM(CASE WHEN l.flags LIKE '%\\Flagged%' THEN 1 ELSE 0 END)
FROM messages m
JOIN message_locations l ON l.message_id = m.id
GROUP BY m.thread_id, m.account_id;

INSERT INTO drafts
  (id, account_id, mode, in_reply_to, references_hdr, subject, fromaddr,
   toaddrs, ccaddrs, bccaddrs, body_text, attachments, status, sent_message_id,
   created_at, updated_at)
SELECT CAST(id AS TEXT), CAST(account AS TEXT),
       CASE WHEN in_reply_to IS NOT NULL AND trim(in_reply_to) <> '' THEN 'reply' ELSE 'new' END,
       in_reply_to, references_hdr, subject, fromaddr, toaddrs, ccaddrs, bccaddrs,
       body_text, attachments, status, message_id, created_at, updated_at
FROM _v5_drafts;

INSERT INTO sent_messages
  (id, account_id, draft_id, message_id, envelope, subject, size, queue_id,
   appended, sent_folder, sent_uid, sent_at)
SELECT CAST(id AS TEXT), CAST(account AS TEXT), NULL, message_id, envelope, subject,
       size, queue_id, appended, sent_folder, sent_uid, sent_at
FROM _v5_sent_messages;

DROP TABLE _v6_map2;
DROP TABLE _v6_map;
DROP TABLE _v5_messages;
DROP TABLE _v5_folders;
DROP TABLE _v5_accounts;
DROP TABLE _v5_drafts;
DROP TABLE _v5_sent_messages;

${SCHEMA_V6_INDEXES}
${SCHEMA_V6_TRIGGERS}
${FTS_SCHEMA_SQL}
INSERT INTO messages_fts(messages_fts) VALUES('rebuild');
`;

export const MIGRATE_V6_FK_CHECK: string = "SELECT * FROM pragma_foreign_key_check";
export const MIGRATE_V6_COMMIT: string = "COMMIT; PRAGMA foreign_keys = ON; PRAGMA user_version = 6;";
export const MIGRATE_V6_ROLLBACK: string = "ROLLBACK; PRAGMA foreign_keys = ON;";

/** v1->v2 migration step 1: does accounts already have the v2 column? */
export const HAS_SETUP_SOURCE: string =
  "SELECT name FROM pragma_table_info('accounts') WHERE name = 'setup_source'";

/** v1->v2 migration step 2: add the column to a v1-era accounts table. */
export const MIGRATE_ADD_SETUP_SOURCE: string = "ALTER TABLE accounts ADD COLUMN setup_source TEXT";

/** v2->v3 migration step 1: does accounts already have the SMTP columns? */
export const HAS_SMTP_HOST: string =
  "SELECT name FROM pragma_table_info('accounts') WHERE name = 'smtp_host'";

/** v2->v3 migration step 2: add SMTP endpoint columns to a v2-era table. */
export const MIGRATE_ADD_SMTP: string =
  "ALTER TABLE accounts ADD COLUMN smtp_host TEXT; ALTER TABLE accounts ADD COLUMN smtp_port INTEGER";

/** v3->v4 migration step 1: does accounts already have the transport columns? */
export const HAS_SOCKET_TYPE: string =
  "SELECT name FROM pragma_table_info('accounts') WHERE name = 'socket_type'";

/** v3->v4 migration step 2: add the per-endpoint transport columns. */
export const MIGRATE_ADD_SOCKET_TYPE: string =
  "ALTER TABLE accounts ADD COLUMN socket_type TEXT; ALTER TABLE accounts ADD COLUMN smtp_socket_type TEXT";

/** v4->v5 migration: does messages already have the retention columns? */
export const HAS_MESSAGE_ID: string =
  "SELECT name FROM pragma_table_info('messages') WHERE name = 'message_id'";

export const MIGRATE_ADD_RETENTION: string =
  "ALTER TABLE messages ADD COLUMN message_id TEXT; " +
  "ALTER TABLE messages ADD COLUMN content_hash TEXT; " +
  "ALTER TABLE messages ADD COLUMN durability TEXT NOT NULL DEFAULT 'local-only'; " +
  "ALTER TABLE messages ADD COLUMN payload_level INTEGER NOT NULL DEFAULT 3";

/** The schema stamp applied after DDL and migration. The identity index is
 *  created here, not in the DDL, because an old messages table does not have
 *  the new columns until the ALTER phase has run. */
export const STAMP_USER_VERSION: string =
  `PRAGMA user_version = ${SCHEMA_VERSION}; ` +
  "CREATE INDEX IF NOT EXISTS idx_messages_identity ON messages (message_id, content_hash)";
