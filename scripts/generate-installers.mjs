// SPDX-License-Identifier: MIT
// Render dist/install.sh and dist/install.ps1 for the public sure-mail release.
// install.ps1 installs to %LOCALAPPDATA%\Programs\sure-mail, the same path as
// the click-to-install sure-mail-setup.exe.

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { writeInstallers } from "@shing.wong/sure-wasm-helper/installer";

const here = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(here, "..");
const config = JSON.parse(readFileSync(resolve(ROOT, "sure-pack.json"), "utf8"));

const outAt = process.argv.indexOf("--out-dir");
const outDir = resolve(ROOT, outAt === -1 ? "dist" : process.argv[outAt + 1]);

const result = await writeInstallers({
  app: config.app,
  repo: "ShingWong/sure-mail",
  binaryName: config.app,
  defaultWindowsSubdir: "Programs\\sure-mail",
  outDir,
});

console.log(`installers: ${result.shPath}`);
console.log(`installers: ${result.ps1Path}`);
