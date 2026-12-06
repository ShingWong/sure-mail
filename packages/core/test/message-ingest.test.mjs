// D25 / M6 embedded-core spine: `message.ingest` stores a raw RFC 5322
// message with no network. v6 emits two core-owned writes: the logical
// message and its mailbox location. Every test drives the real core.wasm
// export surface and executes the emitted store.exec effects by hand.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadCore } from "./helpers/load.mjs";

const fixtures = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "mime");
const raw = readFileSync(join(fixtures, "ascii-simple.eml"), "latin1");
const rawB64 = Buffer.from(raw, "latin1").toString("base64");

async function readyCore() {
  const core = await loadCore();
  assert.equal(core.sm_init("{}"), 0);
  return core;
}

function start(core, args) {
  return core.op_start("message.ingest", JSON.stringify(args));
}

function effects(core) {
  return JSON.parse(core.op_effects());
}

function feed(core, effect, result = { rows: [], changes: 1, insertId: 0 }) {
  return core.op_feed("store.result", JSON.stringify({ id: effect.id, ...result }));
}

test("message.ingest emits the logical message and its location", async () => {
  const core = await readyCore();
  const opId = start(core, { account: 3, folder: "INBOX", uid: 42, rawB64 });
  assert.ok(opId > 0);

  const all = effects(core);
  assert.equal(all.length, 3);
  const [, message, location] = all;
  assert.equal(message.kind, "store.exec");
  assert.equal(message.store, "account:3");
  assert.match(message.sql, /INSERT INTO messages .*ON CONFLICT\(id\) DO UPDATE/);
  assert.doesNotMatch(message.sql, /identity_kind =/);
  assert.equal(message.params[0], "3:ascii-1@example.com", "deterministic message id");
  assert.equal(message.params[1], "3", "account id is text");
  assert.equal(message.params[3], "ascii-1@example.com", "normalized Message-ID");
  assert.equal(message.params[5], "message-id");
  assert.equal(message.params[9], "Invoice October");
  assert.equal(message.params[10], "Me");
  assert.equal(message.params[11], "You <you@example.com>");
  assert.equal(message.params[15], "Hi,\r\nPlease find the invoice attached.\r\n\r\nRegards,\r\nMe\r\n");
  assert.equal(message.params[18], rawB64, "raw source retained");

  assert.equal(location.store, "account:3");
  assert.match(location.sql, /INSERT INTO message_locations .*ON CONFLICT\(id\) DO UPDATE/);
  assert.equal(location.params[0], "3:INBOX:0:42", "deterministic location id");
  assert.equal(location.params[1], "3:ascii-1@example.com");
  assert.equal(location.params[2], "3");
  assert.equal(location.params[3], "3:INBOX", "folder id");
  assert.equal(location.params[4], 42);
  assert.equal(location.params[5], 0);
  assert.equal(location.params[8], "[]", "no flags by default");
  assert.equal(location.params[11], "ingest");

  feed(core, all[0]);
  feed(core, message);
  assert.notEqual(JSON.parse(core.op_status(opId)).state, "done", "waits for the location write");
  feed(core, location);
  const status = JSON.parse(core.op_status(opId));
  assert.equal(status.state, "done", JSON.stringify(status));
  assert.equal(status.result.stored, true);
  assert.equal(status.result.store, "account:3");
  assert.equal(status.result.subject, "Invoice October");
  assert.equal(status.result.messageId, "<ascii-1@example.com>");
  assert.equal(status.result.size, Buffer.byteLength(raw, "latin1"));
  assert.equal(effects(core).length, 0, "op emits no extra effects");
});

test("message.ingest accepts an explicit store and flags; seen is deduped", async () => {
  const core = await readyCore();
  const opId = start(core, {
    store: "account:7",
    account: 7,
    folder: "Sent",
    uid: 9,
    uidvalidity: 11,
    rawB64,
    flags: ["\\Seen", "\\Answered"],
    internaldate: 1760000000000,
    size: 1234,
    seen: true,
  });
  assert.ok(opId > 0);
  const all = effects(core);
  const [, message, location] = all;
  assert.equal(message.store, "account:7");
  assert.equal(location.params[3], "7:Sent");
  assert.equal(location.params[5], 11);
  assert.deepEqual(JSON.parse(location.params[8]), ["\\Seen", "\\Answered"], "seen is not duplicated");
  assert.equal(location.params[6], 1760000000000);
  assert.equal(location.params[7], 1234);
  feed(core, all[0]);
  feed(core, message);
  feed(core, location);
  assert.equal(JSON.parse(core.op_status(opId)).state, "done");
});

test("message.ingest rejects bad arguments with -1 before any effect", async () => {
  const core = await readyCore();
  assert.equal(start(core, { account: 1, folder: "INBOX", uid: 1 }), -1, "rawB64 required");
  assert.equal(start(core, { account: 1, folder: "INBOX", uid: 1, rawB64: "not base64!" }), -1, "invalid base64");
  assert.equal(start(core, { account: 1, folder: "", uid: 1, rawB64 }), -1, "folder required");
  assert.equal(start(core, { account: 1, folder: "INBOX", uid: 0, rawB64 }), -1, "uid must be positive");
  assert.equal(start(core, { folder: "INBOX", uid: 1, rawB64 }), -1, "needs store or account");
  const loose = start(core, { account: 1, folder: "INBOX", uid: 1, rawB64, flags: "\\Seen" });
  assert.ok(loose > 0, "a non-array flags value is ignored, not fatal");
  const [, , location] = effects(core);
  assert.equal(location.params[8], "[]", "non-array flags are ignored");
});

test("message.ingest surfaces a store error and fails the op", async () => {
  const core = await readyCore();
  const opId = start(core, { account: 2, folder: "INBOX", uid: 5, rawB64 });
  const [, message] = effects(core);
  core.op_feed(
    "store.result",
    JSON.stringify({ id: message.id, error: { code: -5, where: "store.exec", detail: "disk full" } }),
  );
  const status = JSON.parse(core.op_status(opId));
  assert.equal(status.state, "error");
  assert.equal(status.error.code, -5);
  assert.equal(status.error.detail, "disk full");
});
