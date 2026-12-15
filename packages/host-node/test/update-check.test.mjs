// A build stamp is a hash, not a version. checkUpdate must not offer an older
// published release as an "update" to a newer local build (that is how the
// fixed binary got replaced by October's preview).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { checkUpdate } from "../src/serve.ts";

async function manifestUrl(t, manifest) {
  const server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(manifest));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}/latest.json`;
}

function manifest(released, builtAt) {
  const key = `${process.platform}-${process.arch === "arm64" ? "arm64" : "x64"}`;
  return {
    version: "0.1.0",
    tag: "v0.1.0-preview.10",
    released,
    notes: "",
    assets: { [key]: { build: "f1e5f9016565", url: "http://127.0.0.1/payload", sha256: "0", size: 1, builtAt } },
  };
}

function setBuildDate(t, value) {
  const previous = process.env["SURE_MAIL_BUILD_DATE"];
  if (value === undefined) delete process.env["SURE_MAIL_BUILD_DATE"];
  else process.env["SURE_MAIL_BUILD_DATE"] = value;
  t.after(() => {
    if (previous === undefined) delete process.env["SURE_MAIL_BUILD_DATE"];
    else process.env["SURE_MAIL_BUILD_DATE"] = previous;
  });
}

test("a local build newer than the published release is not offered as an update", async (t) => {
  setBuildDate(t, "2026-11-28T13:00:00.000Z");
  const url = await manifestUrl(t, manifest("2026-11-28", "2026-11-28T12:00:00.000Z"));
  const result = await checkUpdate({ current: "0.1.0 (build 08737422bc8c)", manifestUrl: url });
  assert.equal(result.available, false);
  assert.match(String(result.reason), /newer than the published release/);
});

test("a published release newer than the local build is still offered", async (t) => {
  setBuildDate(t, "2026-10-20T10:00:00.000Z");
  const url = await manifestUrl(t, manifest("2026-11-28", "2026-11-28T12:00:00.000Z"));
  const result = await checkUpdate({ current: "0.1.0 (build 08737422bc8c)", manifestUrl: url });
  assert.equal(result.available, true);
});

test("an undated build keeps the old stamp-inequality behaviour", async (t) => {
  setBuildDate(t, undefined);
  const url = await manifestUrl(t, manifest("2026-11-28", "2026-11-28T12:00:00.000Z"));
  const result = await checkUpdate({ current: "0.1.0 (build 08737422bc8c)", manifestUrl: url });
  assert.equal(result.available, true);
});

test("the updater mapping keeps the UI's latest/tag/notes/build shape", async (t) => {
  setBuildDate(t, undefined);
  const url = await manifestUrl(t, manifest("2026-11-28", "2026-11-28T12:00:00.000Z"));
  const result = await checkUpdate({ current: "0.1.0 (build 08737422bc8c)", manifestUrl: url });
  assert.equal(result.ok, true);
  assert.equal(result.currentBuild, "08737422bc8c");
  assert.equal(result.latest.version, "0.1.0");
  assert.equal(result.latest.build, "f1e5f9016565");
  assert.equal(result.latest.tag, "v0.1.0-preview.10");
  assert.equal(result.latest.notes, "");
  assert.equal(result.latest.size, 1);
  assert.equal(result.selfUpdate, false);
});

test("an unpublished platform reports a clear error, not an update", async (t) => {
  setBuildDate(t, undefined);
  const url = await manifestUrl(t, { version: "0.1.0", tag: "v", assets: {} });
  const result = await checkUpdate({ current: "0.1.0 (build 08737422bc8c)", manifestUrl: url });
  assert.equal(result.ok, false);
  assert.equal(result.available, undefined);
  assert.match(String(result.error), /no asset published/);
});
