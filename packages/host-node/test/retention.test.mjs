// D23: retention is configurable, but enforcement is core-owned. These tests
// drive the real reactor against REAL SQLite files: policy validation, dry-run
// planning, tiered degradation, the last-copy guard, pinned mail, and the
// configurable final-row decision. No host ever writes retention SQL.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { MailCore, dataPaths, storePath } from "../src/index.ts";

const DAY = 86400000; // messages.internaldate is epoch milliseconds
const nowMs = () => Date.now();

function fixture(t, policy) {
  const home = mkdtempSync(join(tmpdir(), "sure-mail-retention-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const corePromise = MailCore.load({ dataDir: home, log: () => {} });
  return { home, corePromise, policy, t };
}

async function boot(ctx) {
  const core = await ctx.corePromise;
  ctx.t?.after?.(() => core.close());
  const rc = core.init(ctx.policy ? { retention: ctx.policy } : {});
  return { core, rc };
}

function dbFor(ctx, store) {
  return new DatabaseSync(storePath(dataPaths(ctx.home), store));
}

/** Seed one logical message and its INBOX location in the v6 schema. */
function seed(ctx, { uid, ageDays, flags = "[]", durability = "server", level = 3, size = 1000 }) {
  const db = dbFor(ctx, "account:1");
  const messageId = `1:m${uid}@example.com`;
  db.prepare(
    "INSERT OR IGNORE INTO folders (id, account_id, path, name) VALUES ('1:INBOX', '1', 'INBOX', 'INBOX')",
  ).run();
  db.prepare(
    `INSERT INTO messages
      (id, account_id, thread_id, message_id, content_hash, identity_kind, headers, subject,
       fromaddr, toaddr, body_text, body_html, attachments, raw, created_at)
     VALUES (?, '1', ?, ?, 'abc123', 'message-id', '{}', ?, 'sender@example.com',
             'me@example.com', 'body', '<b>body</b>', '[]', ?, ?)`,
  ).run(
    messageId,
    `1:m${uid}@example.com`,
    `m${uid}@example.com`,
    `subject-${uid}`,
    "raw".repeat(100),
    nowMs() - ageDays * DAY,
  );
  db.prepare(
    `INSERT INTO message_locations
      (id, message_id, account_id, folder_id, uid, uidvalidity, internaldate, size,
       flags, durability, payload_level, source)
     VALUES (?, ?, '1', '1:INBOX', ?, 1, ?, ?, ?, ?, ?, 'imap')`,
  ).run(
    `1:INBOX:1:${uid}`,
    messageId,
    uid,
    nowMs() - ageDays * DAY,
    size,
    flags,
    durability,
    level,
  );
  db.close();
}

function rows(ctx) {
  const db = dbFor(ctx, "account:1");
  const out = db
    .prepare(
      "SELECT l.uid, m.subject, l.flags, m.raw, m.body_html, m.body_text, l.durability, l.payload_level " +
        "FROM message_locations l JOIN messages m ON m.id = l.message_id ORDER BY l.uid",
    )
    .all();
  db.close();
  return out;
}

async function apply(core, opts = {}) {
  const opId = core.startOp("retention.apply", { store: "account:1", ...opts });
  if (opId < 0) return { opId };
  const status = await core.drive(opId, { timeoutMs: 10000 });
  assert.equal(status.state, "done", JSON.stringify(status));
  return { opId, result: status.result };
}

test("retention policy is configurable and validated at init", async (t) => {
  const a = fixture(t, { default: { maxAgeDays: 30, tiers: ["raw"] } });
  const good = await boot(a);
  assert.equal(good.rc, 0);
  good.core.close();

  const b = fixture(t, { default: { maxAgeDays: -1 } });
  const bad = await boot(b);
  assert.equal(bad.rc, -1, "negative age fails closed");
  bad.core.close();

  const c = fixture(t, { default: { maxAgeDays: 30, surprise: true } });
  const unknown = await boot(c);
  assert.equal(unknown.rc, -1, "unknown policy key fails closed");
  unknown.core.close();

  const d = fixture(t, { default: {} });
  const empty = await boot(d);
  assert.equal(empty.rc, -1, "a policy must bound something");
  empty.core.close();
});

test("retention.apply is disabled until a policy is configured", async (t) => {
  const ctx = fixture(t, null);
  const { core } = await boot(ctx);
  await core.ensureSchema("account:1");
  assert.ok((await apply(core)).opId < 0, "no policy -> no eviction op");
  core.close();
});

test("dry run plans tiered degradation without touching rows", async (t) => {
  const ctx = fixture(t, {
    default: { maxAgeDays: 30, requireDurableCopy: false, tiers: ["raw", "body_html", "headers"], finalRow: "keep" },
  });
  const { core } = await boot(ctx);
  await core.ensureSchema("account:1");
  seed(ctx, { uid: 1, ageDays: 60 });
  seed(ctx, { uid: 2, ageDays: 1 });

  const planned = await apply(core, { dryRun: true });
  assert.equal(planned.result.considered, 1, "only rows past maxAgeDays are candidates");
  assert.equal(planned.result.degraded, 1);
  assert.equal(planned.result.removed, 0, "finalRow keep by default");
  assert.equal(planned.result.dryRun, true);
  assert.equal(rows(ctx)[0].payload_level, 3, "dry run writes nothing");

  const applied = await apply(core);
  assert.equal(applied.result.degraded, 1);
  const after = rows(ctx);
  assert.equal(after[0].payload_level, 0, "all configured tiers dropped");
  assert.equal(after[0].raw, null);
  assert.equal(after[0].body_text, null);
  assert.equal(after[0].subject, "subject-1", "header fields survive");
  assert.equal(after[1].payload_level, 3, "recent mail untouched");
  core.close();
});

test("last-copy guard and pinned mail block eviction and surface conflicts", async (t) => {
  const ctx = fixture(t, {
    default: { maxAgeDays: 30, requireDurableCopy: true, tiers: ["raw"], keepFlagged: true },
  });
  const { core } = await boot(ctx);
  await core.ensureSchema("account:1");
  seed(ctx, { uid: 1, ageDays: 60, durability: "local-only" });
  seed(ctx, { uid: 2, ageDays: 60, durability: "server", flags: '["\\\\Flagged"]' });
  seed(ctx, { uid: 3, ageDays: 60, durability: "server" });

  const applied = await apply(core);
  assert.equal(applied.result.blocked, 2, "last copy and pinned row both skipped");
  assert.equal(applied.result.conflicts, 1, "only the last copy is a durability conflict");
  assert.equal(applied.result.degraded, 1);
  const after = rows(ctx);
  assert.equal(after[0].payload_level, 3, "last copy preserved");
  assert.equal(after[1].payload_level, 3, "pinned mail preserved");
  assert.equal(after[2].payload_level, 2, "server-backed mail degrades one configured tier");
  core.close();
});

test("finalRow remove is opt-in and only affects header-only rows", async (t) => {
  const ctx = fixture(t, {
    default: { maxAgeDays: 7, requireDurableCopy: false, tiers: [], finalRow: "remove" },
  });
  const { core } = await boot(ctx);
  await core.ensureSchema("account:1");
  seed(ctx, { uid: 1, ageDays: 30, level: 0 });
  seed(ctx, { uid: 2, ageDays: 30, level: 3 });

  const applied = await apply(core);
  assert.equal(applied.result.removed, 1);
  assert.equal(applied.result.degraded, 0, "empty tier list means no degradation");
  assert.deepEqual(rows(ctx).map((r) => r.uid), [2]);
  core.close();
});

test("maxBytes-only policies act only over budget, and only as far as needed", async (t) => {
  const ctx = fixture(t, {
    default: { maxBytes: 1500, tiers: ["raw"], requireDurableCopy: false },
  });
  const { core } = await boot(ctx);
  await core.ensureSchema("account:1");
  seed(ctx, { uid: 1, ageDays: 1, size: 1000 });
  seed(ctx, { uid: 2, ageDays: 1, size: 1000 });

  const applied = await apply(core);
  assert.equal(applied.result.considered, 1, "stop once the budget is met");
  assert.equal(applied.result.degraded, 1);
  assert.deepEqual(rows(ctx).map((r) => r.payload_level), [2, 3]);
  core.close();

  const under = fixture(t, {
    default: { maxBytes: 5000, tiers: ["raw"], requireDurableCopy: false },
  });
  const roomy = await boot(under);
  await roomy.core.ensureSchema("account:1");
  seed(under, { uid: 1, ageDays: 1, size: 1000 });
  const noop = await apply(roomy.core);
  assert.equal(noop.result.considered, 0, "under budget, nothing is planned");
  assert.equal(rows(under)[0].payload_level, 3);
  roomy.core.close();
});

test("per-store policy overrides can be set and read at runtime", async (t) => {
  const ctx = fixture(t, null);
  const { core } = await boot(ctx);
  await core.ensureSchema("account:1");
  const setId = core.startOp("retention.policy", {
    store: "account:1",
    policy: { maxBytes: 1000000, tiers: ["raw"] },
  });
  assert.ok(setId > 0);
  const set = core.status(setId);
  assert.equal(set.state, "done", JSON.stringify(set));
  assert.equal(set.result.policy.maxBytes, 1000000);
  assert.deepEqual(set.result.policy.tiers, ["raw"]);

  const getId = core.startOp("retention.policy", { store: "account:1" });
  const got = core.status(getId);
  assert.equal(got.result.policy.maxBytes, 1000000, "override persists in the core");
  core.close();
});
