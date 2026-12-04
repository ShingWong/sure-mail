// Package sure-mail as one executable for this platform.
//
// The generic SEA packaging (esbuild bundle, asset embedding, content-addressed
// cache extraction, launcher prelude, postject injection) now lives in
// `@shing.wong/sure-wasm-helper` and is invoked through `sure-pack`. This file
// is the product entry point: it fixes the sure-mail inputs and the default
// output path, and lets `--out` override it.
//
//     ./dist/sure-mail
//
// Double-click (or run with no arguments): it extracts the UI and core.wasm to
// a content-addressed cache, starts `serve --ui`, and opens the browser. Every
// other verb passes through untouched.
//
//   node scripts/package.mjs [--out <path>]
//
// Requires `npm run build` first (core.wasm + dist-web). The helper validates
// each input and exits non-zero with E_PACKAGE_INPUT when one is missing.

import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { runSurePackCli } from "@shing.wong/sure-wasm-helper/packager";

const here = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(here, "..");
const CONFIG = join(ROOT, "sure-pack.json");

const config = JSON.parse(readFileSync(CONFIG, "utf8"));
const outFlag = process.argv.indexOf("--out");
const defaultName = process.platform === "win32" ? `${config.out}.exe` : config.out;
const out = outFlag > -1 ? resolve(process.argv[outFlag + 1]) : resolve(ROOT, defaultName);

// The helper resolves config-relative inputs against the working directory.
// Make `node scripts/package.mjs` behave the same from any cwd.
process.chdir(ROOT);

const code = await runSurePackCli(["--config", CONFIG, "--out", out]);
if (code !== 0) process.exitCode = code;
