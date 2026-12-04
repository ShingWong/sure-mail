// SPDX-License-Identifier: MIT
// Generate a GitHub release manifest fragment via the shared helper.
//
//   node scripts/release-manifest.mjs \
//     --binary dist/sure-mail-linux-x64 \
//     --out dist/latest-linux.json \
//     --tag v0.1.0 --platform linux --arch x64 \
//     --asset-name sure-mail-linux-x64

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { buildReleaseManifestFragment } from "@shing.wong/sure-wasm-helper/manifest";

const here = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(here, "..");
const pkg = JSON.parse(readFileSync(resolve(ROOT, "package.json"), "utf8"));

function flag(name, fallback) {
  const at = process.argv.indexOf(`--${name}`);
  if (at === -1) return fallback;
  const value = process.argv[at + 1];
  if (value === undefined || value.startsWith("--")) {
    console.error(`E_RELEASE_ARG: --${name} needs a value`);
    process.exit(2);
  }
  return value;
}

const binary = resolve(flag("binary", ""));
if (binary === ROOT) {
  console.error("E_RELEASE_ARG: --binary is required");
  process.exit(2);
}

const version = flag("version", pkg.version);
const tag = flag("tag", `v${version}`);
const repo = flag("repo", "ShingWong/sure-mail");
const platform = flag("platform", process.platform);
const arch = flag("arch", process.arch);
const out = resolve(flag("out", "dist/latest.json"));
const assetName = flag("asset-name", `${pkg.name}-${platform}-${arch}`);

try {
  const manifest = buildReleaseManifestFragment({
    binary,
    out,
    version,
    tag,
    repo,
    platform,
    arch,
    assetName,
    build: flag("build", undefined),
    released: flag("released", undefined),
    url: flag("url", undefined),
    allowLoopback: process.argv.includes("--allow-loopback"),
  });
  const asset = manifest.assets[`${platform}-${arch}`];
  console.log(
    `release-manifest: ${out.split("/").pop()} · ${version} · ${platform}-${arch} · ` +
      `build ${asset.build ?? "?"} · ${asset.size} B · ${asset.sha256.slice(0, 12)}…`,
  );
} catch (error) {
  const code = error?.code ?? "E_RELEASE_MANIFEST";
  console.error(`${code}: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
