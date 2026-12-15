// Shared store endpoint: the local host executes core-owned SQL against the
// same SQLite files the CLI uses (SURE_MAIL_HOME / ~/.sure-mail), instead of the
// browser keeping a second OPFS copy that never sees CLI-created accounts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startStaticServer } from "../src/serve.ts";
import { dataPaths } from "../src/index.ts";

async function boot(t) {
  const dir = mkdtempSync(join(tmpdir(), "sure-mail-shared-store-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const outDir = join(dir, "web");
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, "index.html"), "<html></html>");
  const server = await startStaticServer({ port: 0, outDir, sharedStore: true, storeRoot: dir });
  t.after(() => server.close());
  return { server, dir };
}

function exec(port, body) {
  return fetch(`http://127.0.0.1:${port}/__store`, {
    method: "POST",
    headers: { "x-sure-mail": "1", "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

test("GET /__store advertises a shared store; POST needs the custom header", async (t) => {
  const { server } = await boot(t);
  const probe = await fetch(`http://127.0.0.1:${server.port}/__store`);
  assert.equal(probe.status, 200);
  assert.deepEqual(await probe.json(), { ok: true, shared: true });

  const forbidden = await fetch(`http://127.0.0.1:${server.port}/__store`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ store: "registry", sql: "SELECT 1", params: [] }),
  });
  assert.equal(forbidden.status, 403);
});

test("store.exec writes the CLI's registry.sqlite and reads it back", async (t) => {
  const { server, dir } = await boot(t);
  const ddl = await exec(server.port, {
    store: "registry",
    sql: "CREATE TABLE accounts (id INTEGER PRIMARY KEY, address TEXT)",
    params: [],
  });
  assert.equal((await ddl.json()).ok, true);

  const insert = await exec(server.port, {
    store: "registry",
    sql: "INSERT INTO accounts (address) VALUES (?)",
    params: ["cli@example.com"],
  });
  assert.equal((await insert.json()).result.insertId, 1);

  const select = await exec(server.port, {
    store: "registry",
    sql: "SELECT id, address FROM accounts ORDER BY id",
    params: [],
  });
  assert.deepEqual((await select.json()).result.rows, [{ id: 1, address: "cli@example.com" }]);
  assert.ok(existsSync(dataPaths(dir).registryDb), "the CLI's registry file, not an OPFS copy");
});

test("store names are validated by the core contract", async (t) => {
  const { server } = await boot(t);
  const bad = await exec(server.port, { store: "bogus", sql: "SELECT 1", params: [] });
  assert.equal(bad.status, 200);
  const body = await bad.json();
  assert.equal(body.ok, false);
  assert.match(body.error, /unknown store/);
});

test("without sharedStore the probe reports no shared store (dev harness keeps OPFS)", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "sure-mail-static-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const outDir = join(dir, "web");
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, "index.html"), "<html></html>");
  const server = await startStaticServer({ port: 0, outDir });
  t.after(() => server.close());
  const probe = await fetch(`http://127.0.0.1:${server.port}/__store`);
  assert.equal(probe.status, 200);
  assert.deepEqual(await probe.json(), { ok: true, shared: false });
});
