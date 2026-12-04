// D22 / M6: the native-messaging bridge is the same core reactor behind a
// length-prefixed JSON frame protocol. Tests speak the real framing to a real
// CLI child; no in-process shortcuts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const cliPath = join(here, "..", "src", "sure-mail.ts");
const emlPath = join(here, "..", "..", "core", "test", "fixtures", "mime", "ascii-simple.eml");
const raw = readFileSync(emlPath, "latin1");

function frame(request) {
  const body = Buffer.from(JSON.stringify(request), "utf8");
  const head = Buffer.alloc(4);
  head.writeUInt32LE(body.length, 0);
  return Buffer.concat([head, body]);
}

test("sure-mail host answers ping, parses a message and refuses unknown ops", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "sure-mail-host-test-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const child = spawn(process.execPath, [cliPath, "host"], {
    env: { ...process.env, SURE_MAIL_HOME: home },
    stdio: ["pipe", "pipe", "pipe"],
  });
  t.after(() => child.kill());
  let stderr = "";
  child.stderr.on("data", (d) => (stderr += d));

  let buffer = Buffer.alloc(0);
  const chunks = child.stdout[Symbol.asyncIterator]();
  async function next() {
    for (;;) {
      if (buffer.length >= 4) {
        const length = buffer.readUInt32LE(0);
        if (buffer.length >= 4 + length) {
          const body = buffer.subarray(4, 4 + length);
          buffer = buffer.subarray(4 + length);
          return JSON.parse(body.toString("utf8"));
        }
      }
      const { value, done } = await chunks.next();
      if (done) throw new Error(`stdout closed early; stderr: ${stderr}`);
      buffer = Buffer.concat([buffer, value]);
    }
  }

  child.stdin.write(frame({ id: 1, kind: "ping" }));
  assert.deepEqual(await next(), { id: 1, state: "done", result: { pong: true } });

  child.stdin.write(frame({
    id: 2,
    kind: "mime.parse",
    args: { rawB64: Buffer.from(raw, "latin1").toString("base64") },
  }));
  const parsed = await next();
  assert.equal(parsed.id, 2);
  assert.equal(parsed.state, "done");
  assert.equal(parsed.result.headers.subject, "Invoice October");
  assert.equal(parsed.result.messageId, "<ascii-1@example.com>");

  child.stdin.write(frame({ id: 3, kind: "mail.selfDestruct" }));
  const refused = await next();
  assert.equal(refused.id, 3);
  assert.equal(refused.state, "error");
  assert.equal(refused.error.code, -6);

  child.stdin.end();
  const code = await new Promise((resolve) => child.on("close", resolve));
  assert.equal(code, 0, stderr);
});
