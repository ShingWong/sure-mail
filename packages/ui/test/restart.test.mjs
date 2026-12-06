// The Settings "Install and restart" promise: the page waits for the new build
// before reloading. Injected clock/timers keep this offline and fast.
import { test } from "node:test";
import assert from "node:assert/strict";
import { waitForRestart } from "../src/shell/chrome.ts";

function clock() {
  let now = 0;
  return {
    now: () => now,
    sleep: async (ms) => {
      now += ms;
    },
  };
}

test("waitForRestart returns reloaded when the new build answers", async () => {
  const { now, sleep } = clock();
  const answers = [{ ok: true, currentBuild: "old" }, { ok: true, currentBuild: "new" }];
  let calls = 0;
  const outcome = await waitForRestart(
    async () => answers[Math.min(calls++, answers.length - 1)],
    (info) => info.currentBuild === "new",
    { sleep, now, deadlineMs: 10000 },
  );
  assert.equal(outcome, "reloaded");
  assert.equal(calls, 2, "the first (old) answer is not accepted");
});

test("waitForRestart survives a down listener and a null probe", async () => {
  const { now, sleep } = clock();
  let calls = 0;
  const outcome = await waitForRestart(
    async () => {
      calls++;
      if (calls === 1) throw new Error("ECONNREFUSED"); // old process exiting
      if (calls === 2) return null; // listener not bound yet
      return { ok: true, currentBuild: "new" };
    },
    (info) => info.currentBuild === "new",
    { sleep, now, deadlineMs: 10000 },
  );
  assert.equal(outcome, "reloaded");
  assert.equal(calls, 3);
});

test("waitForRestart times out instead of reloading into a dead page", async () => {
  const { now, sleep } = clock();
  let calls = 0;
  const outcome = await waitForRestart(
    async () => {
      calls++;
      return { ok: true, currentBuild: "old" };
    },
    (info) => info.currentBuild === "new",
    { sleep, now, deadlineMs: 5000, intervalMs: 1000 },
  );
  assert.equal(outcome, "timed-out");
  assert.ok(calls >= 4, "it retried until the deadline");
});
