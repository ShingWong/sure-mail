// The dual-port local host built on createLoopbackHost: product endpoints on
// the UI port, the relay protocol on the second port, and the helper's 426
// answer for a plain browser GET. Ports are ephemeral — never 8787/8788.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket } from "ws";
import { startUiHost } from "../src/index.ts";

function uiDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "sure-mail-ui-host-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const web = join(dir, "web");
  mkdirSync(web, { recursive: true });
  writeFileSync(join(web, "index.html"), "<!doctype html><title>sure-mail</title>");
  writeFileSync(join(web, "app.js"), "export const x = 1;\n");
  writeFileSync(join(web, "core.wasm"), Buffer.from([0, 97, 115, 109]));
  return { dir, web };
}

function manifestServer(t, manifest) {
  const server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(manifest));
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      t.after(() => new Promise((done) => server.close(done)));
      resolve(`http://127.0.0.1:${server.address().port}/latest.json`);
    });
  });
}

function wsConnect(t, url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const frames = [];
    ws.on("message", (raw) => frames.push(JSON.parse(String(raw))));
    ws.on("open", () => {
      t.after(() => ws.close());
      resolve({
        ws,
        async wait(pred, timeoutMs = 2000) {
          const started = Date.now();
          while (Date.now() - started < timeoutMs) {
            const index = frames.findIndex(pred);
            if (index >= 0) return frames.splice(index, 1)[0];
            await new Promise((done) => setTimeout(done, 10));
          }
          throw new Error(`no matching frame; got ${JSON.stringify(frames)}`);
        },
      });
    });
    ws.on("error", reject);
  });
}

test("the UI host serves the app, /__store and /__update on ephemeral ports", async (t) => {
  const { dir, web } = uiDir(t);
  const key = `${process.platform}-${process.arch === "arm64" ? "arm64" : "x64"}`;
  const manifestUrl = await manifestServer(t, {
    version: "0.1.0",
    tag: "v0.1.0-preview.12",
    notes: "notes",
    released: "2026-11-30",
    assets: {
      [key]: {
        build: "abc123abc123",
        url: "http://127.0.0.1:1/payload",
        sha256: "0",
        size: 42,
        builtAt: "2026-11-30T12:00:00.000Z",
      },
    },
  });

  const host = await startUiHost({
    outDir: web,
    port: 0,
    relayPort: 0,
    sharedStore: true,
    storeRoot: dir,
    update: { current: "0.1.0 (build abc123abc123)", manifestUrl },
  });
  t.after(() => host.close());

  const index = await fetch(host.url);
  assert.equal(index.status, 200);
  assert.equal(index.headers.get("cross-origin-opener-policy"), "same-origin");
  assert.equal(index.headers.get("cross-origin-embedder-policy"), "require-corp");
  assert.match(await index.text(), /sure-mail/);

  const wasm = await fetch(new URL("core.wasm", host.url));
  assert.equal(wasm.status, 200);
  assert.equal(wasm.headers.get("content-type"), "application/wasm");

  const probe = await fetch(new URL("__store", host.url));
  assert.deepEqual(await probe.json(), { ok: true, shared: true });
  const forbidden = await fetch(new URL("__store", host.url), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ store: "registry", sql: "SELECT 1", params: [] }),
  });
  assert.equal(forbidden.status, 403);

  const update = await fetch(new URL("__update", host.url));
  assert.equal(update.status, 200);
  const info = await update.json();
  assert.equal(info.ok, true);
  assert.equal(info.latest.tag, "v0.1.0-preview.12");
  assert.equal(info.latest.notes, "notes");
  assert.equal(info.latest.size, 42);
  assert.equal(info.available, false);

  const unauthenticated = await fetch(new URL("__update/download", host.url), { method: "POST" });
  assert.equal(unauthenticated.status, 403);
});

test("the relay port answers 426 and still speaks the sure-mail protocol", async (t) => {
  const { web } = uiDir(t);
  const host = await startUiHost({ outDir: web, port: 0, relayPort: 0 });
  t.after(() => host.close());

  const plain = await fetch(host.relayUrl.replace(/^ws:/, "http:"));
  assert.equal(plain.status, 426);
  const body = await plain.json();
  assert.match(body.message, /WebSocket only/);
  assert.equal(body.uiUrl, host.url);

  const client = await wsConnect(t, host.relayUrl);
  client.ws.send(JSON.stringify({ kind: "write", transport: "nobody", b64: "" }));
  const unknown = await client.wait((frame) => frame.kind === "error");
  assert.match(unknown.error, /unknown transport/);

  client.ws.send("not json");
  const malformed = await client.wait((frame) => frame.kind === "error" && /malformed JSON/.test(frame.error));
  assert.match(malformed.error, /malformed JSON/);
});
