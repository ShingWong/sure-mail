// D21 / M6 spine: mime.parse is a public pure op over the same parser that
// imap.fetch uses. Every test goes through the real core.wasm export surface.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadCore, loadProbes } from "./helpers/load.mjs";

const probes = await loadProbes();
const fixtures = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "mime");
const names = ["ascii-simple", "nested-multipart", "reply-chain", "unicode-attachment", "utf8-quoted"];

for (const name of names) {
  test(`mime.parse op matches the fetch parser: ${name}`, async () => {
    const raw = readFileSync(join(fixtures, name + ".eml"), "latin1");
    const expected = JSON.parse(probes.probeMime(raw));
    const core = await loadCore();
    assert.equal(core.sm_init("{}"), 0);
    const opId = core.op_start("mime.parse", JSON.stringify({ rawB64: Buffer.from(raw, "latin1").toString("base64") }));
    assert.ok(opId > 0);
    const status = JSON.parse(core.op_status(opId));
    assert.equal(status.state, "done", JSON.stringify(status));
    for (const key of ["headers", "structure", "bodyText", "bodyHtml", "attachments", "threadKey"]) {
      assert.deepEqual(status.result[key], expected[key], key);
    }
    assert.equal(status.result.messageId, expected.headers.messageId ?? "");
    assert.equal(status.result.size, Buffer.byteLength(raw, "latin1"));
    assert.equal(JSON.parse(core.op_effects()).length, 0, "pure op emits no effects");
  });
}

test("mime.parse exposes raw provenance headers and optional attachment bytes", async () => {
  const bytes = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x00, 0xff]);
  const raw = [
    "From: Alice <alice@example.com>",
    "To: me@example.com",
    "Subject: Receipt",
    "X-Provenance: ledger",
    "X-Provenance: second",
    'Content-Type: multipart/mixed; boundary="B"',
    "",
    "--B",
    "Content-Type: text/plain; charset=utf-8",
    "",
    "see attached",
    "--B",
    "Content-Type: application/pdf",
    'Content-Disposition: attachment; filename="receipt.pdf"',
    "Content-ID: <part-1@example.com>",
    "Content-Transfer-Encoding: base64",
    "",
    bytes.toString("base64"),
    "--B--",
    "",
  ].join("\r\n");
  const rawB64 = Buffer.from(raw, "latin1").toString("base64");
  const core = await loadCore();
  assert.equal(core.sm_init("{}"), 0);

  const metaOp = core.op_start("mime.parse", JSON.stringify({ rawB64 }));
  const meta = JSON.parse(core.op_status(metaOp)).result;
  assert.deepEqual(meta.rawHeaders["x-provenance"], ["ledger", "second"]);
  assert.deepEqual(meta.rawHeaders["message-id"], undefined);
  assert.equal(meta.attachments[0].partPath, "1");
  assert.equal(meta.attachments[0].disposition, "attachment");
  assert.equal(meta.attachments[0].contentId, "<part-1@example.com>");
  assert.equal(meta.attachments[0].dataB64, undefined, "bytes are opt-in");

  const dataOp = core.op_start("mime.parse", JSON.stringify({ rawB64, attachmentData: true }));
  const withData = JSON.parse(core.op_status(dataOp)).result;
  assert.equal(withData.attachments[0].dataB64, bytes.toString("base64"));
  assert.equal(withData.attachments[0].size, bytes.length);
});

test("mime.parse op rejects missing or invalid rawB64 with -1", async () => {
  const core = await loadCore();
  assert.equal(core.sm_init("{}"), 0);
  assert.equal(core.op_start("mime.parse", "{}"), -1, "rawB64 required");
  assert.equal(core.op_start("mime.parse", JSON.stringify({ rawB64: "not-base64!" })), -1, "invalid base64 refused");
});
