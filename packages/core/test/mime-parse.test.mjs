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

test("mime.parse op rejects missing or invalid rawB64 with -1", async () => {
  const core = await loadCore();
  assert.equal(core.sm_init("{}"), 0);
  assert.equal(core.op_start("mime.parse", "{}"), -1, "rawB64 required");
  assert.equal(core.op_start("mime.parse", JSON.stringify({ rawB64: "not-base64!" })), -1, "invalid base64 refused");
});
