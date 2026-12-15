// The .xpi packager against a synthetic plugin checkout: no proprietary
// source involved. Proves the bridge + embedded-spine overlay, the MV2 and
// MV3 manifest handling, and the provenance manifest. Requires dist-spine,
// which `npm run build` produces before CI runs the tests.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const EXT_ID = "positronic-email-plugin@positronic-ai.us";

function pluginTree(background) {
  const dir = mkdtempSync(join(tmpdir(), "sure-mail-plugin-"));
  mkdirSync(join(dir, "js"), { recursive: true });
  writeFileSync(join(dir, "js", "bg.js"), "// synthetic background\n");
  writeFileSync(join(dir, "tab.html"), '<div id="tab-tiers"></div>\n<script src="js/tab.js"></script>\n');
  writeFileSync(join(dir, "settings.html"), "<body><h1>Settings</h1></body>\n");
  writeFileSync(
    join(dir, "manifest.json"),
    JSON.stringify({
      manifest_version: background.manifest_version,
      name: "Synthetic plugin",
      version: "0.0.1",
      permissions: ["storage"],
      background,
      browser_specific_settings: { gecko: { id: EXT_ID } },
    }),
  );
  return dir;
}

function buildXpi(dir) {
  const out = join(dir, "out.xpi");
  const r = spawnSync(process.execPath, [join(ROOT, "scripts", "package-xpi.mjs"), "--plugin", dir, "--out", out], {
    encoding: "utf8",
  });
  assert.equal(r.status, 0, `signal=${r.signal} error=${r.error}\n${r.stdout}\n${r.stderr}`);
  return out;
}

function entries(xpi) {
  const code = [
    "import sys,zipfile,json",
    "z=zipfile.ZipFile(sys.argv[1])",
    "print(json.dumps({n: z.read(n).decode('utf-8', 'replace') for n in z.namelist()}))",
  ].join("\n");
  const r = spawnSync("python3", ["-c", code, xpi], { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
}

test("package-xpi: MV2 overlay ships bridge + spine and keeps the plugin tree intact", () => {
  const dir = pluginTree({ scripts: ["js/bg.js"] });
  try {
    const files = entries(buildXpi(dir));
    const manifest = JSON.parse(files["manifest.json"]);
    assert.deepEqual(manifest.background.scripts, ["js/bg.js", "js/bridge.js", "spine/spine.js", "js/spine.js"]);
    assert.ok(manifest.permissions.includes("nativeMessaging"));
    assert.ok(manifest.permissions.includes("unlimitedStorage"));
    assert.ok(manifest.permissions.includes("messagesRead"), "raw message reads need messagesRead");
    assert.match(manifest.content_security_policy, /wasm-unsafe-eval/);
    assert.doesNotMatch(manifest.content_security_policy, /['"]unsafe-eval['"]/);
    for (const name of [
      "spine/spine.js",
      "spine/store-worker.js",
      "spine/core.wasm",
      "spine/sqlite3.wasm",
      "spine/sqlite3-opfs-async-proxy.js",
      "spine/spine-meta.json",
      "js/spine.js",
      "js/spine-status.js",
      "js/bridge.js",
      "js/bridge-status.js",
    ]) {
      assert.ok(files[name] !== undefined, `missing ${name}`);
    }
    assert.match(files["tab.html"], /id="tab-suremail-spine"/);
    assert.match(files["tab.html"], /js\/spine-status\.js/);
    assert.match(files["VENDOR.md"], /embedded spine/);
    assert.match(files["VENDOR.md"], /core ABI: \d+\.\d+\.\d+/);

    // The spine bundle is the real artifact, not a placeholder.
    assert.match(files["spine/spine.js"], /SureMailSpine/);
    assert.match(files["js/spine.js"], /SUREMAIL_SPINE_INGEST/);
    // Background scripts share one global scope: overlays must not leak
    // top-level consts (the real plugin already declares `state`).
    assert.match(files["js/bridge.js"], /^\(function \(\) \{/);
    assert.match(files["js/spine.js"], /^\(function \(\) \{/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("package-xpi: an MV3 service_worker manifest becomes classic background scripts", () => {
  const dir = pluginTree({ manifest_version: 3, service_worker: "js/bg.js", type: "module" });
  try {
    const manifest = JSON.parse(entries(buildXpi(dir))["manifest.json"]);
    assert.deepEqual(manifest.background.scripts, ["js/bg.js", "js/bridge.js", "spine/spine.js", "js/spine.js"]);
    assert.equal(manifest.background.type, undefined, "classic scripts, not a module");
    assert.match(manifest.content_security_policy.extension_pages, /wasm-unsafe-eval/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("package-xpi: refuses a plugin whose manifest is not the Positronic email plugin", () => {
  const dir = mkdtempSync(join(tmpdir(), "sure-mail-plugin-"));
  try {
    writeFileSync(
      join(dir, "manifest.json"),
      JSON.stringify({ manifest_version: 2, name: "other", version: "1", permissions: [], background: { scripts: [] } }),
    );
    const r = spawnSync(process.execPath, [join(ROOT, "scripts", "package-xpi.mjs"), "--plugin", dir], { encoding: "utf8" });
    assert.equal(r.status, 2);
    assert.match(r.stderr, /does not look like/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("package-xpi: refuses a plugin tree whose markers changed", () => {
  const dir = pluginTree({ scripts: ["js/bg.js"] });
  try {
    writeFileSync(join(dir, "tab.html"), "<body>no markers</body>\n");
    const r = spawnSync(process.execPath, [join(ROOT, "scripts", "package-xpi.mjs"), "--plugin", dir], { encoding: "utf8" });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /markers changed/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
