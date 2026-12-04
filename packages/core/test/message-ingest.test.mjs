// D25 / M6 embedded-core spine: `message.ingest` stores a raw RFC 5322
// message from a plugin (`messages.getRaw`) as a normal messages row with no
// network. Every test drives the real core.wasm export surface and executes
// the emitted store.exec effect by hand, the same contract every host uses.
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

test("message.ingest emits one core-owned message upsert and completes on the store result", async () => {
  const core = await readyCore();
  const opId = start(core, { account: 3, folder: "INBOX", uid: 42, rawB64 });
  assert.ok(opId > 0);

  const effects = JSON.parse(core.op_effects());
  assert.equal(effects.length, 1);
  const [eff] = effects;
  assert.equal(eff.kind, "store.exec");
  assert.equal(eff.store, "account:3");
  assert.match(eff.sql, /INSERT INTO messages .*ON CONFLICT\(account, folder, uid\) DO UPDATE/);
  assert.match(eff.sql, /message_id = COALESCE/);

  // The row carries the parsed identity, not the plugin's guess.
  assert.equal(eff.params[0], 3);
  assert.equal(eff.params[1], "INBOX");
  assert.equal(eff.params[2], 42);
  assert.equal(eff.params[3], "[]", "no flags by default");
  assert.equal(eff.params[7], "Invoice October");
  assert.equal(eff.params[8], "Me", "fromaddr display name");
  assert.equal(eff.params[9], "You <you@example.com>", "toaddr list");
  assert.equal(eff.params[15], "<ascii-1@example.com>", "normalised message id");
  assert.match(eff.params[16], /^[0-9a-f]+$/, "content hash");
  assert.equal(eff.params[14], rawB64, "raw source retained for the embedded store");

  assert.equal(core.op_feed("store.result", JSON.stringify({ id: eff.id, rows: [], changes: 1, insertId: 0 })), 0);
  const status = JSON.parse(core.op_status(opId));
  assert.equal(status.state, "done", JSON.stringify(status));
  assert.equal(status.result.stored, true);
  assert.equal(status.result.store, "account:3");
  assert.equal(status.result.subject, "Invoice October");
  assert.equal(status.result.messageId, "<ascii-1@example.com>");
  assert.equal(status.result.size, Buffer.byteLength(raw, "latin1"));
  assert.equal(JSON.parse(core.op_effects()).length, 0, "op emits no extra effects");
});

test("message.ingest accepts an explicit store and flags; seen is deduped", async () => {
  const core = await readyCore();
  const opId = start(core, {
    store: "account:7",
    account: 7,
    folder: "Sent",
    uid: 9,
    rawB64,
    flags: ["\\Seen", "\\Answered"],
    internaldate: 1760000000000,
    size: 1234,
    seen: true,
  });
  assert.ok(opId > 0);
  const [eff] = JSON.parse(core.op_effects());
  assert.equal(eff.store, "account:7");
  assert.deepEqual(JSON.parse(eff.params[3]), ["\\Seen", "\\Answered"], "seen is not duplicated");
  assert.equal(eff.params[4], 1760000000000);
  assert.equal(eff.params[5], 1234);
  core.op_feed("store.result", JSON.stringify({ id: eff.id, rows: [], changes: 1, insertId: 0 }));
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
  const [eff] = JSON.parse(core.op_effects());
  assert.equal(eff.params[3], "[]", "non-array flags are ignored");
});

test("message.ingest surfaces the store error and fails the op", async () => {
  const core = await readyCore();
  const opId = start(core, { account: 2, folder: "INBOX", uid: 5, rawB64 });
  const [eff] = JSON.parse(core.op_effects());
  core.op_feed(
    "store.result",
    JSON.stringify({ id: eff.id, error: { code: -5, where: "store.exec", detail: "disk full" } }),
  );
  const status = JSON.parse(core.op_status(opId));
  assert.equal(status.state, "error");
  assert.equal(status.error.code, -5);
  assert.equal(status.error.detail, "disk full");
});
