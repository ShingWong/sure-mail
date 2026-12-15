// Cold-start gate for the packaged binary: spawn, find the bound UI port from
// stdout, and measure until the first HTTP 200 with a non-trivial body. The
// generic bench lives in `@shing.wong/sure-wasm-helper/bench-cold`; this file
// only fixes sure-mail's binary, arguments and budget.
//
//   node scripts/bench-cold.mjs [--binary <path>]
//
// The budget is never adjusted silently. Run `npm run package` first.

import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { assertColdStart } from "@shing.wong/sure-wasm-helper/bench-cold";

const here = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(here, "..");

const flag = process.argv.indexOf("--binary");
const binary = flag > -1 ? resolve(process.argv[flag + 1]) : resolve(ROOT, "dist", "sure-mail");

try {
  await assertColdStart({
    binary,
    args: ["--no-open", "--port", "0", "--relay-port", "0"],
    runs: 5,
    budgetMs: 350,
    // The UI's index.html is a few KB; anything smaller means we measured an
    // error page rather than the app.
    minBodyBytes: 1024,
  });
} catch (error) {
  const code = error && typeof error === "object" && "code" in error ? String(error.code) : "";
  console.error(`${code ? `${code}: ` : ""}${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
