// Update relaunch wiring: the packaged launcher records the caller's ORIGINAL
// arguments before it rewrites process.argv into `serve --ui --ui-dir <build>`.
// A restart must use those originals, or the new binary serves the old build's
// UI directory and the "restart" silently keeps the old assets.
import { test } from "node:test";
import assert from "node:assert/strict";
import { applyUpdate, updateRelaunchArgs } from "../src/serve.ts";

test("relaunch uses the launcher's original arguments, not the rewritten argv", () => {
  const rewritten = ["serve", "--ui", "--ui-dir", "/home/user/.cache/sure-mail/ui-old"];
  const original = ["--no-open", "--port", "9000", "--relay-port", "9001"];
  assert.deepEqual(
    updateRelaunchArgs(rewritten, { SURE_MAIL_LAUNCH_ARGS: JSON.stringify(original) }),
    original,
  );
});

test("an empty original argv is preserved: a double-clicked app has no flags", () => {
  const rewritten = ["serve", "--ui", "--ui-dir", "/home/user/.cache/sure-mail/ui-old"];
  assert.deepEqual(updateRelaunchArgs(rewritten, { SURE_MAIL_LAUNCH_ARGS: "[]" }), []);
});

test("a malformed or non-string stash falls back to argv", () => {
  const argv = ["serve", "--ui"];
  assert.deepEqual(updateRelaunchArgs(argv, { SURE_MAIL_LAUNCH_ARGS: "not json" }), argv);
  assert.deepEqual(updateRelaunchArgs(argv, { SURE_MAIL_LAUNCH_ARGS: JSON.stringify([1, 2]) }), argv);
  assert.deepEqual(updateRelaunchArgs(argv, {}), argv);
});

test("applyUpdate refuses to swap a source-run host (it would replace node)", async () => {
  const previous = process.env["SURE_MAIL_BUILD"];
  delete process.env["SURE_MAIL_BUILD"];
  try {
    // A manifest URL that cannot be reached proves the guard runs before any
    // download: a source-run host must never reach the file swap.
    const result = await applyUpdate({ current: "0.1.0", manifestUrl: "http://127.0.0.1:1/nope" });
    assert.equal(result.ok, false);
    assert.match(String(result.error), /started from source/);
  } finally {
    if (previous !== undefined) process.env["SURE_MAIL_BUILD"] = previous;
  }
});
