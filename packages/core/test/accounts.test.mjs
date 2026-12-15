// Account registry (src/runtime/accounts) through the real core.wasm.
import { test } from "node:test";
import assert from "node:assert/strict";
import { loadCore } from "./helpers/load.mjs";

const ACCOUNT = '{"address":"a@example.com","host":"imap.example.com","port":993,"tls":true,"user":"a@example.com"}';

async function readyCore(config = "{}") {
  const core = await loadCore();
  assert.equal(core.sm_init(config), 0);
  return core;
}

test("account_add assigns sequential ids and validates input", async () => {
  const core = await readyCore();
  assert.equal(core.account_add(ACCOUNT), 1);
  assert.equal(core.account_add(ACCOUNT), 2);
  assert.equal(core.account_add("not json"), -1);
  assert.equal(core.account_add('{"address":"x@y.z"}'), -1, "host required");
  assert.equal(core.account_add('{"host":"imap.example.com"}'), -1, "address required");
});

test("account_list returns the registry as JSON", async () => {
  const core = await readyCore();
  core.account_add(ACCOUNT);
  const list = JSON.parse(core.account_list());
  assert.equal(list.length, 1);
  assert.deepEqual(list[0], {
    id: 1,
    address: "a@example.com",
    host: "imap.example.com",
    port: 993,
    tls: true,
    user: "a@example.com",
  });
});

test("account_update replaces fields, keeps id, reports not-found", async () => {
  const core = await readyCore();
  core.account_add(ACCOUNT);
  assert.equal(
    core.account_update(1, '{"address":"a@example.com","host":"imap2.example.com","port":143,"tls":false,"user":"a@example.com"}'),
    0,
  );
  const list = JSON.parse(core.account_list());
  assert.equal(list[0].host, "imap2.example.com");
  assert.equal(list[0].port, 143);
  assert.equal(list[0].tls, false);
  assert.equal(list[0].id, 1);
  assert.equal(core.account_update(99, ACCOUNT), -2);
  assert.equal(core.account_update(1, '{"host":"missing-address.example.com"}'), -1);
});

test("account_remove deletes or reports not-found", async () => {
  const core = await readyCore();
  core.account_add(ACCOUNT);
  assert.equal(core.account_remove(1), 0);
  assert.equal(JSON.parse(core.account_list()).length, 0);
  assert.equal(core.account_remove(1), -2);
});

test("sm_init seeds the registry from persisted rows and ids stay monotonic", async () => {
  const core = await readyCore(
    JSON.stringify({ accounts: [{ id: 5, address: "old@example.com", host: "imap.example.com" }] }),
  );
  const list = JSON.parse(core.account_list());
  assert.equal(list.length, 1);
  assert.equal(list[0].id, 5);
  assert.equal(core.account_add(ACCOUNT), 6, "next id is above the seeded max");
});

test("sm_init rejects malformed account seeds", async () => {
  const core = await loadCore();
  assert.equal(core.sm_init('{"accounts":[{"id":0}]}'), -1, "id must be >= 1");
  assert.equal(core.sm_init('{"accounts":"nope"}'), -1, "accounts must be an array");
});

test("account_add carries setup_source into the registry and the persist effect (schema v2)", async () => {
  const core = await readyCore();
  core.account_add(
    '{"address":"a@example.com","host":"imap.example.com","port":993,"tls":true,"user":"a@example.com","setup_source":"ispdb"}',
  );
  const list = JSON.parse(core.account_list());
  assert.equal(list[0].setup_source, "ispdb");
  const effects = JSON.parse(core.op_effects());
  assert.equal(effects.length, 1);
  assert.equal(effects[0].kind, "store.exec");
  assert.match(effects[0].sql, /setup_source/);
  assert.equal(effects[0].params[8], "ispdb", "column value in the v2 upsert");
});

test("account_add carries the D13 transport fields; plaintext is rejected", async () => {
  const core = await readyCore();
  assert.equal(
    core.account_add(
      '{"address":"a@example.com","host":"imap.example.com","port":143,"tls":true,"user":"a@example.com","socket_type":"starttls","smtp_socket_type":"starttls"}',
    ),
    1,
  );
  const list = JSON.parse(core.account_list());
  assert.equal(list[0].socket_type, "starttls");
  assert.equal(list[0].smtp_socket_type, "starttls");
  const effects = JSON.parse(core.op_effects());
  assert.match(effects[0].sql, /socket_type/);
  assert.equal(effects[0].params[11], "starttls", "socket_type column value");
  assert.equal(effects[0].params[12], "starttls", "smtp_socket_type column value");
  // plaintext / unknown transports are rejected (D13 keeps plaintext out)
  assert.equal(
    core.account_add('{"address":"b@example.com","host":"imap.example.com","port":143,"tls":false,"user":"b@example.com","socket_type":"plain"}'),
    -1,
  );
  assert.equal(
    core.account_add('{"address":"c@example.com","host":"imap.example.com","port":993,"tls":true,"user":"c@example.com","smtp_socket_type":"nope"}'),
    -1,
  );
});

function driveSchema(core, version, columns) {
  const opId = core.op_start("store.query", '{"store":"registry","query":"schema"}');
  assert.ok(opId > 0);
  const drain = () => JSON.parse(core.op_effects());
  const seen = [];
  let queued = drain();
  let guard = 0;
  while (JSON.parse(core.op_status(opId)).state !== "done" && guard++ < 80) {
    const eff = queued[0];
    assert.ok(eff, "schema op stalled without an effect");
    seen.push(eff.sql);
    let rows = [];
    if (eff.sql.includes("pragma_user_version")) {
      rows = [{ user_version: version }];
    } else if (eff.sql.includes("pragma_table_info('accounts')") && eff.sql.includes("'setup_source'")) {
      rows = columns.setup_source ? [{ name: "setup_source" }] : [];
    } else if (eff.sql.includes("pragma_table_info('accounts')") && eff.sql.includes("'smtp_host'")) {
      rows = columns.smtp_host ? [{ name: "smtp_host" }] : [];
    } else if (eff.sql.includes("pragma_table_info('accounts')") && eff.sql.includes("'socket_type'")) {
      rows = columns.socket_type ? [{ name: "socket_type" }] : [];
    } else if (eff.sql.includes("pragma_table_info('messages')") && eff.sql.includes("'message_id'")) {
      rows = columns.message_id ? [{ name: "message_id" }] : [];
    } else if (eff.sql.includes("pragma_table_info('messages')") && eff.sql.includes("'account_id'")) {
      rows = columns.account_id ? [{ name: "account_id" }] : [];
    } else if (eff.sql.includes("pragma_foreign_key_check")) {
      rows = [];
    }
    core.op_feed("store.result", JSON.stringify({ id: eff.id, rows, changes: 0, insertId: 0 }));
    queued = drain();
  }
  const status = JSON.parse(core.op_status(opId));
  assert.equal(status.state, "done", JSON.stringify(status));
  return seen;
}

test("store.query schema migrates v1..v5 to the v6 normalized schema", async () => {
  const core = await readyCore();

  const fresh = driveSchema(core, 0, {
    setup_source: true,
    smtp_host: true,
    socket_type: true,
    message_id: true,
    account_id: false,
  });
  assert.ok(fresh.some((sql) => /PRAGMA user_version = 5/.test(sql)), "v5 stamp runs first");
  assert.ok(fresh.some((sql) => /PRAGMA foreign_keys = OFF; BEGIN;/.test(sql)), "v6 transaction opens");
  assert.ok(fresh.some((sql) => /ALTER TABLE messages RENAME TO _v5_messages/.test(sql)), "v6 swap runs");
  assert.ok(fresh.some((sql) => /pragma_foreign_key_check/.test(sql)), "FK check runs before commit");
  assert.ok(fresh.some((sql) => /PRAGMA user_version = 6/.test(sql)), "v6 stamp runs");

  const v2 = driveSchema(core, 2, {
    setup_source: true,
    smtp_host: false,
    socket_type: false,
    message_id: false,
    account_id: false,
  });
  assert.ok(v2.some((sql) => /ALTER TABLE accounts ADD COLUMN smtp_host TEXT/.test(sql)));
  assert.ok(v2.some((sql) => /ALTER TABLE accounts ADD COLUMN socket_type TEXT/.test(sql)));
  assert.ok(v2.some((sql) => /ALTER TABLE messages ADD COLUMN message_id TEXT/.test(sql)));
  assert.ok(v2.some((sql) => /PRAGMA user_version = 6/.test(sql)));

  const v1 = driveSchema(core, 1, {
    setup_source: false,
    smtp_host: false,
    socket_type: false,
    message_id: false,
    account_id: false,
  });
  assert.ok(v1.some((sql) => /ALTER TABLE accounts ADD COLUMN setup_source TEXT/.test(sql)));
  assert.ok(v1.some((sql) => /PRAGMA user_version = 6/.test(sql)));

  const v5 = driveSchema(core, 5, {
    setup_source: true,
    smtp_host: true,
    socket_type: true,
    message_id: true,
    account_id: false,
  });
  assert.ok(v5.some((sql) => /PRAGMA foreign_keys = OFF; BEGIN;/.test(sql)));
  assert.ok(v5.some((sql) => /PRAGMA user_version = 6/.test(sql)));

  const v6 = driveSchema(core, 6, { account_id: true });
  assert.deepEqual(v6, ["SELECT user_version FROM pragma_user_version"], "a v6 file is a no-op");
});

test("store.query schema fails cleanly on a store error feed", async () => {
  const core = await readyCore();
  const opId = core.op_start("store.query", '{"store":"registry","query":"schema"}');
  const [eff] = JSON.parse(core.op_effects());
  core.op_feed("store.result", JSON.stringify({ id: eff.id, error: { code: -5, where: "store.exec", detail: "disk full" } }));
  const status = JSON.parse(core.op_status(opId));
  assert.equal(status.state, "error");
  assert.equal(status.error.code, -5);
  assert.equal(status.error.detail, "disk full");
});
