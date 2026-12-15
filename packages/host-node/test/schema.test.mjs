// Schema v5 + v1->v5 / v2->v5 / v3->v5 migrations through the REAL reactor
// and REAL sqlite files: fresh stores get the v5 schema (drafts,
// sent_messages, accounts SMTP + transport columns); v1/v2/v3-era files are
// migrated in place (data preserved, user_version stamped) and stay
// idempotent on re-run. The core owns every statement.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { MailCore, dataPaths, storePath } from "../src/index.ts";

// The v1 DDL, exactly as schema.ts shipped it before M2 (this is the
// historical artifact a real user file contains).
const SCHEMA_V1 = `PRAGMA user_version = 1;

CREATE TABLE IF NOT EXISTS accounts (
  id INTEGER PRIMARY KEY,
  address TEXT NOT NULL,
  host TEXT NOT NULL,
  port INTEGER NOT NULL DEFAULT 993,
  tls INTEGER NOT NULL DEFAULT 1,
  "user" TEXT NOT NULL,
  auth TEXT NOT NULL DEFAULT 'plain',
  password TEXT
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
  PRIMARY KEY (account, folder, uid)
);

CREATE INDEX IF NOT EXISTS idx_messages_thread ON messages (thread_key);
CREATE INDEX IF NOT EXISTS idx_messages_folder ON messages (account, folder, uid);

CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
  subject,
  fromaddr,
  body_text,
  content='messages',
  content_rowid='rowid',
  tokenize='unicode61'
);
`;

// The v2 DDL (M2-era artifact): accounts gained setup_source.
const SCHEMA_V2 = SCHEMA_V1.replace("PRAGMA user_version = 1;", "PRAGMA user_version = 2;").replace(
  "  password TEXT\n);",
  "  password TEXT,\n  setup_source TEXT\n);",
);

// The v3 DDL (M3-era artifact): accounts gained the SMTP endpoint columns
// and the drafts/sent_messages tables.
const SCHEMA_V3 =
  SCHEMA_V2.replace("PRAGMA user_version = 2;", "PRAGMA user_version = 3;").replace(
    "  setup_source TEXT\n);",
    "  setup_source TEXT,\n  smtp_host TEXT,\n  smtp_port INTEGER\n);",
  ) +
  `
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
`;

function tempHome(t) {
  const home = mkdtempSync(join(tmpdir(), "sure-mail-schema-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

function columns(db, table) {
  return db
    .prepare(`SELECT name FROM pragma_table_info('${table}')`)
    .all()
    .map((r) => r.name);
}

function userVersion(db) {
  return db.prepare("PRAGMA user_version").get().user_version;
}

test("ensureSchema applies schema v6 to a fresh registry", async (t) => {
  const home = tempHome(t);
  const core = await MailCore.load({ dataDir: home, log: () => {} });
  t.after(() => core.close());
  core.init({});
  await core.ensureSchema("registry");

  const db = new DatabaseSync(dataPaths(home).registryDb);
  assert.ok(columns(db, "accounts").includes("setup_source"), "v2 column present");
  assert.ok(columns(db, "accounts").includes("smtp_host"), "v3 smtp_host column present");
  assert.ok(columns(db, "accounts").includes("smtp_port"), "v3 smtp_port column present");
  assert.ok(columns(db, "accounts").includes("socket_type"), "v4 socket_type column present");
  assert.ok(columns(db, "accounts").includes("smtp_socket_type"), "v4 smtp_socket_type column present");
  assert.ok(columns(db, "messages").includes("message_id"), "identity column present");
  assert.ok(columns(db, "messages").includes("identity_kind"), "identity kind present");
  assert.ok(columns(db, "messages").includes("thread_id"), "thread column present");
  assert.ok(columns(db, "message_locations").includes("payload_level"), "location payload level present");
  assert.ok(columns(db, "message_locations").includes("durability"), "location durability present");
  assert.ok(columns(db, "message_locations").includes("uid"), "location uid present");
  assert.ok(columns(db, "threads").length > 0, "threads table present");
  assert.ok(columns(db, "drafts").length > 0, "drafts table present");
  assert.ok(columns(db, "sent_messages").length > 0, "sent_messages table present");
  assert.equal(userVersion(db), 6);
  db.close();
});

test("ensureSchema migrates a v1 registry file in place, idempotently", async (t) => {
  const home = tempHome(t);
  const registry = dataPaths(home).registryDb;
  const seed = new DatabaseSync(registry);
  seed.exec(SCHEMA_V1);
  seed
    .prepare(
      'INSERT INTO accounts (id, address, host, port, tls, "user", auth, password) VALUES (1,?,?,?,?,?,?,?)',
    )
    .run("me@example.com", "imap.example.com", 993, 1, "me@example.com", "plain", "secret");
  seed.close();

  const core = await MailCore.load({ dataDir: home, log: () => {} });
  t.after(() => core.close());
  core.init({});
  await core.ensureSchema("registry");

  let db = new DatabaseSync(registry);
  const row = db.prepare("SELECT * FROM accounts WHERE id = 1").get();
  assert.equal(row.address, "me@example.com", "existing row preserved");
  assert.equal(row.password, "secret");
  assert.equal(row.setup_source, null, "migrated rows get a NULL source");
  assert.equal(row.smtp_host, null, "migrated rows get a NULL smtp_host");
  assert.equal(row.socket_type, null, "migrated rows get a NULL socket_type");
  assert.ok(columns(db, "accounts").includes("smtp_host"));
  assert.ok(columns(db, "accounts").includes("socket_type"));
  assert.ok(columns(db, "messages").includes("identity_kind"), "v6 identity columns added by migration");
  assert.ok(columns(db, "drafts").length > 0, "drafts table added by migration");
  assert.ok(columns(db, "message_locations").length > 0, "message_locations table added by migration");
  assert.equal(userVersion(db), 6, "user_version stamped after migration");
  db.close();

  // idempotent: a second run finds the columns and skips the ALTERs
  await core.ensureSchema("registry");
  db = new DatabaseSync(registry);
  assert.equal(userVersion(db), 6);
  db.close();

  // and the migrated row flows back through the accounts named query
  const opId = core.startOp("store.query", { store: "registry", query: "accounts" });
  const status = await core.drive(opId, { timeoutMs: 5000 });
  assert.equal(status.state, "done", JSON.stringify(status));
  assert.equal(status.result.rows.length, 1);
  assert.equal(status.result.rows[0].setup_source, null);
  assert.equal(status.result.rows[0].smtp_host, null);
  assert.equal(status.result.rows[0].socket_type, null);
});

test("ensureSchema migrates a v2 registry file in place, preserving rows", async (t) => {
  const home = tempHome(t);
  const registry = dataPaths(home).registryDb;
  const seed = new DatabaseSync(registry);
  seed.exec(SCHEMA_V2);
  seed
    .prepare(
      'INSERT INTO accounts (id, address, host, port, tls, "user", auth, password, setup_source) VALUES (1,?,?,?,?,?,?,?,?)',
    )
    .run("me@example.com", "imap.example.com", 993, 1, "me@example.com", "plain", "secret", "provider");
  seed.close();

  const core = await MailCore.load({ dataDir: home, log: () => {} });
  t.after(() => core.close());
  core.init({});
  await core.ensureSchema("registry");

  const db = new DatabaseSync(registry);
  const row = db.prepare("SELECT * FROM accounts WHERE id = 1").get();
  assert.equal(row.address, "me@example.com", "row preserved");
  assert.equal(row.setup_source, "provider", "v2 data preserved");
  assert.equal(row.smtp_host, null, "v3 column added");
  assert.equal(row.socket_type, null, "v4 column added");
  assert.equal(userVersion(db), 6);
  db.close();
});

test("ensureSchema migrates a v3 registry file in place, preserving rows", async (t) => {
  const home = tempHome(t);
  const registry = dataPaths(home).registryDb;
  const seed = new DatabaseSync(registry);
  seed.exec(SCHEMA_V3);
  seed
    .prepare(
      'INSERT INTO accounts (id, address, host, port, tls, "user", auth, password, setup_source, smtp_host, smtp_port) VALUES (1,?,?,?,?,?,?,?,?,?,?)',
    )
    .run("me@example.com", "imap.example.com", 993, 1, "me@example.com", "plain", "secret", "provider", "smtp.example.com", 465);
  seed.close();

  const core = await MailCore.load({ dataDir: home, log: () => {} });
  t.after(() => core.close());
  core.init({});
  await core.ensureSchema("registry");

  const db = new DatabaseSync(registry);
  const row = db.prepare("SELECT * FROM accounts WHERE id = 1").get();
  assert.equal(row.address, "me@example.com", "row preserved");
  assert.equal(row.smtp_host, "smtp.example.com", "v3 data preserved");
  assert.equal(row.smtp_port, 465);
  assert.equal(row.socket_type, null, "v4 transport column added, NULL for legacy rows");
  assert.equal(row.smtp_socket_type, null);
  assert.equal(userVersion(db), 6);
  db.close();

  // idempotent re-run
  await core.ensureSchema("registry");
  const again = new DatabaseSync(registry);
  assert.equal(userVersion(again), 6);
  again.close();
});

test("account rows persist smtp endpoints + transport end to end", async (t) => {
  const home = tempHome(t);
  const core = await MailCore.load({ dataDir: home, log: () => {} });
  t.after(() => core.close());
  core.init({});
  await core.ensureSchema("registry");
  const id = core.accountAdd({
    address: "a@example.com",
    host: "imap.example.com",
    port: 993,
    tls: true,
    user: "a@example.com",
    auth: "plain",
    password: "pw",
    setup_source: "provider",
    smtp_host: "smtp.example.com",
    smtp_port: 587,
    socket_type: "tls",
    smtp_socket_type: "starttls",
  });
  assert.ok(id > 0);
  await core.flush();

  const db = new DatabaseSync(dataPaths(home).registryDb);
  const row = db.prepare("SELECT smtp_host, smtp_port, socket_type, smtp_socket_type FROM accounts WHERE id = 1").get();
  assert.equal(row.smtp_host, "smtp.example.com");
  assert.equal(row.smtp_port, 587);
  assert.equal(row.socket_type, "tls");
  assert.equal(row.smtp_socket_type, "starttls");
  db.close();
  const listed = core.accountList()[0];
  assert.equal(listed.smtp_host, "smtp.example.com", "account_list carries the endpoint");
  assert.equal(listed.smtp_socket_type, "starttls", "account_list carries the transport");

  // D13 keeps plaintext out: an explicit plaintext transport is invalid.
  assert.equal(core.accountAdd({ address: "b@example.com", host: "imap.example.com", port: 143, tls: false, socket_type: "plain", user: "b@example.com" }), -1);
});

test("schema op surfaces store failures (bogus store name)", async (t) => {
  const home = tempHome(t);
  const core = await MailCore.load({ dataDir: home, log: () => {} });
  t.after(() => core.close());
  core.init({});
  const opId = core.startOp("store.query", { store: "bogus", query: "schema" });
  const status = await core.drive(opId, { timeoutMs: 5000 });
  assert.equal(status.state, "error");
  assert.equal(status.error.code, -5);
  assert.match(status.error.detail, /unknown store/);
});

test("v5 -> v6 migrates a rich mailbox: dedupe, colon paths, fallback ids, drafts and FTS", async (t) => {
  const home = tempHome(t);
  const registry = dataPaths(home).registryDb;
  const seed = new DatabaseSync(registry);
  seed.exec("PRAGMA user_version = 3;");
  seed.close();

  for (const id of [1, 2]) {
    mkdirSync(join(dataPaths(home).accountsDir, String(id)), { recursive: true });
    const db = new DatabaseSync(storePath(dataPaths(home), `account:${id}`));
    db.exec(SCHEMA_V3);
    db.prepare(
      'INSERT INTO accounts (id, address, host, port, tls, "user", auth, password) VALUES (?,?,?,?,?,?,?,?)',
    ).run(id, `user${id}@example.com`, "imap.example.com", 993, 1, `user${id}@example.com`, "plain", "pw");
    db.close();
  }

  const one = new DatabaseSync(storePath(dataPaths(home), "account:1"));
  one.exec(
    "ALTER TABLE messages ADD COLUMN message_id TEXT; " +
      "ALTER TABLE messages ADD COLUMN content_hash TEXT; " +
      "ALTER TABLE messages ADD COLUMN durability TEXT NOT NULL DEFAULT 'local-only'; " +
      "ALTER TABLE messages ADD COLUMN payload_level INTEGER NOT NULL DEFAULT 3;",
  );
  one.prepare("INSERT INTO folders (account, path, name, uidvalidity) VALUES (1,'INBOX','INBOX',7)").run();
  one.prepare("INSERT INTO folders (account, path, name, uidvalidity) VALUES (1,'Archive/2026','Archive/2026',7)").run();
  one.prepare("INSERT INTO folders (account, path, name, uidvalidity) VALUES (1,'Archive:2026','Archive:2026',7)").run();
  const insert = one.prepare(
    `INSERT INTO messages
      (account, folder, uid, flags, internaldate, size, headers, subject, fromaddr, toaddr,
       thread_key, body_text, body_html, attachments, raw, message_id, content_hash)
     VALUES (1,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  );
  insert.run("INBOX", 1, '["\\\\Seen"]', 1760000000000, 100, '{"messageId":"<root-1@example.com>"}',
    "Invoice root", "root@example.com", "me@example.com", "root-1@example.com",
    "invoice root", "", "[]", "raw-root", "<root-1@example.com>", null);
  insert.run("Archive/2026", 2, "[]", 1760000001000, 100, '{"messageId":"<root-1@example.com>"}',
    "Invoice root", "root@example.com", "me@example.com", "root-1@example.com",
    "invoice archive copy", "", "[]", "raw-root", "<root-1@example.com>", null);
  insert.run("Archive:2026", 3, "[]", 1760000002000, 100, "{}",
    "Colon folder", "colon@example.com", "me@example.com", "",
    "colon body", "", "[]", "raw-colon", null, "hash-3");
  one.prepare(
    `INSERT INTO drafts (account, subject, fromaddr, toaddrs, body_text, created_at, updated_at)
     VALUES (1,'Draft subject','me@example.com','[]','draft body',?,?)`,
  ).run(1760000000000, 1760000000000);
  one.prepare(
    `INSERT INTO sent_messages (account, envelope, subject, sent_at) VALUES (1,'{}','sent',?)`,
  ).run(1760000000000);
  one.close();

  const two = new DatabaseSync(storePath(dataPaths(home), "account:2"));
  two.prepare("INSERT INTO folders (account, path, name, uidvalidity) VALUES (2,'INBOX','INBOX',8)").run();
  two.prepare(
    `INSERT INTO messages
      (account, folder, uid, flags, internaldate, size, headers, subject, fromaddr, toaddr,
       thread_key, body_text, body_html, attachments, raw)
     VALUES (2,'INBOX',1,'[]',1760000003000,50,'{"messageId":"<other@example.com>"}',
       'Other account','other@example.com','me@example.com','other@example.com',
       'other body','','[]','raw-other')`,
  ).run();
  two.close();

  const core = await MailCore.load({ dataDir: home, log: () => {} });
  t.after(() => core.close());
  core.init({});
  await core.ensureSchema("account:1");
  await core.ensureSchema("account:2");

  const db = new DatabaseSync(storePath(dataPaths(home), "account:1"));
  assert.equal(userVersion(db), 6);
  assert.equal(db.prepare("SELECT COUNT(*) c FROM messages").get().c, 2, "root duplicate deduped");
  assert.equal(db.prepare("SELECT COUNT(*) c FROM message_locations").get().c, 3, "three copies");
  assert.equal(
    db.prepare("SELECT COUNT(*) c FROM messages WHERE id = '1:root-1@example.com'").get().c,
    1,
    "cross-folder duplicate shares one logical row",
  );
  assert.equal(
    db.prepare("SELECT COUNT(*) c FROM message_locations WHERE message_id = '1:root-1@example.com'").get().c,
    2,
    "both copies are locations",
  );
  assert.equal(
    db.prepare("SELECT folder_id FROM message_locations WHERE id = '1:Archive:2026:7:3'").get().folder_id,
    "1:Archive:2026",
    "a colon in the folder path stays one folder id",
  );
  assert.equal(
    db.prepare("SELECT identity_kind FROM messages WHERE id = '1:content:hash-3'").get().identity_kind,
    "content-hash",
    "no Message-ID falls back to the content hash",
  );
  assert.equal(db.prepare("SELECT COUNT(*) c FROM threads").get().c, 2, "two account-1 threads");
  assert.equal(db.prepare("SELECT COUNT(*) c FROM drafts").get().c, 1, "drafts preserved");
  assert.equal(db.prepare("SELECT COUNT(*) c FROM sent_messages").get().c, 1, "send audit preserved");
  assert.equal(db.prepare("SELECT COUNT(*) c FROM messages_fts").get().c, 2, "FTS rebuilt");
  assert.equal(
    db.prepare("SELECT COUNT(*) c FROM messages_fts WHERE messages_fts MATCH '\"invoice\"'").get().c,
    1,
    "FTS finds the logical root once",
  );

  const thread = await core.drive(
    core.startOp("store.query", { store: "account:1", query: "thread", args: { thread_id: "1:root-1@example.com" } }),
    { timeoutMs: 5000 },
  );
  assert.equal(thread.state, "done", JSON.stringify(thread));
  assert.equal(thread.result.rows[0].unread_count, 1, "one copy is unread");
  assert.equal(thread.result.rows[0].root_message_id, "root-1@example.com");

  const threadMessages = await core.drive(
    core.startOp("store.query", {
      store: "account:1",
      query: "thread_messages",
      args: { thread_id: "1:root-1@example.com" },
    }),
    { timeoutMs: 5000 },
  );
  assert.equal(threadMessages.result.rows.length, 2, "thread reader gets both copies");
  db.close();

  // Expunge the duplicate's last two copies: the logical message and its FTS
  // row disappear; the unrelated fallback-identity message survives.
  const cleanup = new DatabaseSync(storePath(dataPaths(home), "account:1"));
  cleanup.exec("PRAGMA foreign_keys = ON;");
  cleanup.prepare("DELETE FROM message_locations WHERE message_id = '1:root-1@example.com'").run();
  assert.equal(
    cleanup.prepare("SELECT COUNT(*) c FROM messages WHERE id = '1:root-1@example.com'").get().c,
    0,
    "orphan message removed",
  );
  assert.equal(
    cleanup.prepare("SELECT COUNT(*) c FROM messages_fts WHERE messages_fts MATCH '\"invoice\"'").get().c,
    0,
    "orphan FTS entry removed",
  );
  assert.equal(
    cleanup.prepare("SELECT COUNT(*) c FROM messages WHERE id = '1:content:hash-3'").get().c,
    1,
    "the other message survives",
  );
  cleanup.close();
});

test("physical v6 schema matches the published sure-mail-model SchemaInfo", async (t) => {
  const { STORAGE_SCHEMA } = await import("@shing.wong/sure-mail-model");
  const home = tempHome(t);
  const core = await MailCore.load({ dataDir: home, log: () => {} });
  t.after(() => core.close());
  core.init({});
  await core.ensureSchema("account:1");

  const db = new DatabaseSync(storePath(dataPaths(home), "account:1"));
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
    .all()
    .map((row) => row.name)
    .filter((name) => name !== "messages_fts" && !name.startsWith("messages_fts_"))
    .sort();
  const expectedTables = STORAGE_SCHEMA.tables.map((table) => table.tableName).sort();
  assert.deepEqual(tables, [...expectedTables, "sent_messages"].sort(), "model tables plus local send audit");

  for (const table of STORAGE_SCHEMA.tables) {
    const columns = db
      .prepare(`PRAGMA table_info('${table.tableName}')`)
      .all()
      .map((row) => row.name);
    assert.deepEqual(
      columns,
      table.columns.map((column) => column.columnName),
      `${table.tableName} columns match the model`,
    );
  }

  const physicalIndexes = new Set();
  for (const table of STORAGE_SCHEMA.tables) {
    for (const row of db.prepare(`PRAGMA index_list('${table.tableName}')`).all()) {
      if (!row.name.startsWith("sqlite_autoindex_")) physicalIndexes.add(row.name);
    }
  }
  const expectedIndexes = STORAGE_SCHEMA.indexes
    .filter((index) => index.kind !== "fts")
    .map((index) => index.name)
    .sort();
  assert.deepEqual([...physicalIndexes].sort(), expectedIndexes, "logical indexes match the model");
  assert.equal(
    db.prepare("SELECT COUNT(*) c FROM sqlite_master WHERE name = 'messages_fts'").get().c,
    1,
    "the model's FTS index exists",
  );
  db.close();
});

test("a store newer than the core schema is refused, not downgraded", async (t) => {
  const home = tempHome(t);
  mkdirSync(join(dataPaths(home).accountsDir, "1"), { recursive: true });
  const db = new DatabaseSync(storePath(dataPaths(home), "account:1"));
  db.exec("PRAGMA user_version = 7; CREATE TABLE future (id TEXT PRIMARY KEY);");
  db.close();

  const core = await MailCore.load({ dataDir: home, log: () => {} });
  t.after(() => core.close());
  core.init({});
  await assert.rejects(core.ensureSchema("account:1"), /newer than/);

  const check = new DatabaseSync(storePath(dataPaths(home), "account:1"));
  assert.equal(check.prepare("PRAGMA user_version").get().user_version, 7, "left untouched");
  assert.equal(check.prepare("SELECT COUNT(*) c FROM sqlite_master WHERE name = 'messages'").get().c, 0, "no v6 DDL applied");
  check.close();
});
