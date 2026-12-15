// Embedded-core spine in Node: REAL core.wasm + the REAL store worker
// (in-process endpoint, sqlite-wasm in memory). Proves the plugin's path —
// raw RFC 5322 bytes in, a normal messages row out, searchable — with no
// relay and no network. The browser run of the same code is env-gated in
// test/spine.browser.test.mjs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createSpine } from "../src/spine.ts";
import { runStoreWorker } from "../src/store/worker-main.ts";

const here = dirname(fileURLToPath(import.meta.url));
const coreWasm = readFileSync(join(here, "..", "..", "core", "dist", "core.wasm"));
const raw = readFileSync(join(here, "..", "..", "core", "test", "fixtures", "mime", "ascii-simple.eml"), "latin1");

/** In-process store client<->worker pair (Node's sqlite-wasm is in-memory). */
function bootStore() {
  let toClient = null;
  let toWorker = null;
  const workerSide = {
    post: (msg) => queueMicrotask(() => toClient && toClient(msg)),
    onRequest: (cb) => {
      toWorker = cb;
    },
  };
  runStoreWorker(workerSide);
  return {
    post: (msg) => queueMicrotask(() => toWorker && toWorker(msg)),
    onReply: (cb) => {
      toClient = cb;
    },
  };
}

async function boot(t) {
  const spine = await createSpine({ wasm: coreWasm, storeEndpoint: bootStore(), log: () => {} });
  t.after(() => spine.close());
  return spine;
}

test("spine: ready reports core version and no relay", async (t) => {
  const spine = await boot(t);
  const ready = await spine.ready();
  assert.match(ready.version, /^\d+\.\d+\.\d+$/);
  assert.equal(ready.persistent, false, "Node harness is in-memory");
});

test("spine: ingestRaw stores a parsed, searchable messages row", async (t) => {
  const spine = await boot(t);
  const result = await spine.ingest({
    account: 1,
    folder: "INBOX",
    uid: 10,
    rawB64: Buffer.from(raw, "latin1").toString("base64"),
    internaldate: 1760000000000,
  });

  assert.equal(result.stored, true);
  assert.equal(result.store, "account:1");
  assert.equal(result.subject, "Invoice October");
  assert.equal(result.messageId, "<ascii-1@example.com>");
  assert.ok(result.contentHash.length > 0);

  const message = await spine.query("account:1", "message", { account: 1, folder: "INBOX", uid: 10 });
  assert.equal(message.rows.length, 1);
  const row = message.rows[0];
  assert.equal(row.subject, "Invoice October");
  assert.equal(row.fromaddr, "Me");
  assert.equal(row.thread_id, "1:ascii-1@example.com");
  assert.equal(row.message_id, "1:ascii-1@example.com");
  assert.equal(row.rfc_message_id, "ascii-1@example.com");
  assert.match(row.body_text, /Please find the invoice attached/);
  assert.ok(row.raw && row.raw.length > 0, "raw source is retained");

  const search = await spine.query("account:1", "search", { q: "invoice", limit: 20 });
  assert.ok(search.rows.some((r) => r.uid === 10), JSON.stringify(search.rows));

  // The schema is applied once per store; a second ingest reuses it.
  const again = await spine.ingest({
    account: 1,
    folder: "INBOX",
    uid: 11,
    rawB64: Buffer.from(raw, "latin1").toString("base64"),
  });
  assert.equal(again.stored, true);
  const list = await spine.query("account:1", "messages", { account: 1, folder: "INBOX", limit: 50 });
  assert.equal(list.rows.length, 2, "the upsert key is (account, folder, uid)");
});

test("spine: an explicit store name works without an account row", async (t) => {
  const spine = await boot(t);
  const result = await spine.ingest({
    store: "account:4",
    account: 4,
    folder: "Archive",
    uid: 1,
    rawB64: Buffer.from(raw, "latin1").toString("base64"),
    flags: ["\\Seen"],
    seen: true,
  });
  assert.equal(result.store, "account:4");
  const list = await spine.query("account:4", "messages", { account: 4, folder: "Archive", limit: 10 });
  assert.equal(list.rows.length, 1);
  assert.equal(JSON.parse(list.rows[0].flags).filter((f) => f === "\\Seen").length, 1, "seen is deduped");
  assert.equal(list.rows[0].internaldate, null, "unknown internaldate stays null");
});
