// Embedded-core spine in a real browser: the built dist-spine bundle (IIFE
// global + module store worker + sqlite-wasm/OPFS), no relay. Proves the
// plugin's persistence claim, not just the Node harness.
//
//   npm run build:spine
//   SURE_MAIL_SPINE_BROWSER=1 node --test test/spine.browser.test.mjs
//
// Env-gated so plain `npm test` stays offline/dependency-free. Chrome is
// required for OPFS synchronous access handles.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { dirname, extname, join } from "node:path";
import { fileURLToPath } from "node:url";

const enabled = process.env.SURE_MAIL_SPINE_BROWSER === "1";
const EXECUTABLE = process.env.SURE_MAIL_CHROME ?? "/usr/bin/google-chrome";
const here = dirname(fileURLToPath(import.meta.url));
const DIST = join(here, "..", "..", "..", "dist-spine");
const RAW = readFileSync(join(here, "..", "..", "..", "packages", "core", "test", "fixtures", "mime", "ascii-simple.eml"), "latin1");
const RAW_B64 = Buffer.from(RAW, "latin1").toString("base64");

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".wasm": "application/wasm",
};

/** Serve dist-spine with the cross-origin isolation OPFS requires. */
function serveDist() {
  return new Promise((resolve) => {
    const server = createServer((req, res) => {
      const path = new URL(req.url ?? "/", "http://localhost").pathname;
      const file = path === "/" ? "index.html" : path.replace(/^\/+/, "");
      if (file.includes("..")) return res.writeHead(400).end("bad path");
      try {
        const body = readFileSync(join(DIST, file));
        res.writeHead(200, {
          "content-type": MIME[extname(file)] ?? "application/octet-stream",
          "cross-origin-opener-policy": "same-origin",
          "cross-origin-embedder-policy": "require-corp",
          // Mirror the extension-page policy the packaged manifest sets:
          // no eval, but WebAssembly compilation is allowed.
          "content-security-policy": "script-src 'self' 'wasm-unsafe-eval'; object-src 'self'",
          "cache-control": "no-store",
        });
        res.end(body);
      } catch {
        res.writeHead(404).end("not found");
      }
    });
    server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port }));
  });
}

test("spine browser: core boots on OPFS, ingests raw mail, survives reload", { skip: !enabled, timeout: 120000 }, async (t) => {
  const { chromium } = await import("playwright-core");
  const { server, port } = await serveDist();
  const browser = await chromium.launch({
    executablePath: EXECUTABLE,
    headless: true,
    args: ["--enable-features=SharedArrayBuffer", "--allow-file-access-from-files"],
  });
  t.after(async () => {
    await browser.close();
    server.close();
  });

  const page = await browser.newPage();
  const errors = [];
  page.on("pageerror", (err) => errors.push(err.message));

  const url = `http://127.0.0.1:${port}/`;
  await page.goto(url, { waitUntil: "load" });
  try {
    await page.waitForFunction(() => Boolean(window.__spineReady), { timeout: 30000 });
  } catch (err) {
    const out = await page.evaluate(() => document.getElementById("out").textContent);
    throw new Error(`${err.message}; page=${out}; errors=${errors.join(" | ")}`);
  }
  const ready = await page.evaluate(() => window.__spineReady);
  assert.equal(ready.persistent, true, "OPFS sahpool must be persistent in Chrome");
  assert.match(ready.version, /^\d+\.\d+\.\d+$/);

  const stored = await page.evaluate(
    async ({ rawB64 }) => {
      const account = 1;
      return window.spine.ingest({
        account,
        folder: "INBOX",
        uid: 77,
        rawB64,
        internaldate: 1760000000000,
      });
    },
    { rawB64: RAW_B64 },
  );
  assert.equal(stored.stored, true);
  assert.equal(stored.subject, "Invoice October");

  // A fresh worker + OPFS mount after reload must see the same row.
  await page.reload({ waitUntil: "load" });
  await page.waitForFunction(() => Boolean(window.__spineReady), { timeout: 30000 });
  const found = await page.evaluate(async () => {
    const message = await window.spine.query("account:1", "message", { account: 1, folder: "INBOX", uid: 77 });
    const search = await window.spine.query("account:1", "search", { q: "invoice", limit: 10 });
    return { rows: message.rows.length, subject: message.rows[0]?.subject ?? null, hits: search.rows.length };
  });
  assert.equal(found.rows, 1, "message survived the reload");
  assert.equal(found.subject, "Invoice October");
  assert.ok(found.hits >= 1, "FTS index is rebuilt/preserved through OPFS");

  assert.deepEqual(errors, [], `page errors: ${errors.join("; ")}`);
});
