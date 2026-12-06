// Zero-DOM tests for the mail tab contract: persistence privacy, the
// unsaved-draft exclusion, pinned Mailbox, thread dedupe, the dirty-close
// veto, the pre-close capture ordering and the beforeunload gate.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  closeMailTab,
  createMailTabs,
  createMailTabPersistence,
  installBeforeUnload,
  mailTabsShortcut,
  neutralTabTitle,
  normalizeSerializedState,
  sanitizeMeta,
  shouldPersist,
} from "../src/shell/mail-tabs.ts";

function memoryStorage() {
  const map = new Map();
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: (key) => map.delete(key),
    raw: map,
  };
}

test("mail tabs: neutral titles carry no mail content", () => {
  assert.equal(neutralTabTitle("thread"), "Thread");
  assert.equal(neutralTabTitle("compose"), "Draft");
  assert.equal(neutralTabTitle("mailbox"), "Mailbox");
});

test("mail tabs: persistence neutralizes titles and clears dirty", () => {
  const storage = memoryStorage();
  const persistence = createMailTabPersistence(storage, "tabs");
  persistence.save({
    version: 1,
    activeId: "t1",
    tabs: [
      {
        id: "mailbox",
        kind: "mailbox",
        title: "Mailbox",
        pinned: true,
        closable: false,
        meta: { accountId: "1" },
      },
      {
        id: "t1",
        kind: "thread",
        title: "Private subject line",
        pinned: false,
        closable: true,
        dirty: true,
        meta: { accountId: "1", threadId: "1:<root@example.com>", subject: "must not persist" },
      },
      {
        id: "c1",
        kind: "compose",
        title: "Re: payroll",
        pinned: false,
        closable: true,
        dirty: true,
        meta: { accountId: "1", draftId: "1:draft:abc", body: "secret" },
      },
    ],
  });
  const written = storage.getItem("tabs");
  assert.ok(written);
  assert.equal(written.includes("Private subject line"), false, "thread subject never written");
  assert.equal(written.includes("payroll"), false, "draft subject never written");
  assert.equal(written.includes("secret"), false, "draft body never written");
  assert.equal(written.includes("must not persist"), false, "unknown meta keys dropped");
  assert.equal(written.includes('"dirty":true'), false, "persisted dirty flags are cleared");

  const loaded = persistence.load();
  assert.deepEqual(loaded.tabs.map((tab) => tab.title), ["Mailbox", "Thread", "Draft"]);
  assert.deepEqual(loaded.tabs.map((tab) => tab.dirty), [false, false, false]);
  assert.equal(loaded.tabs[1].meta.threadId, "1:<root@example.com>");
  assert.equal(loaded.tabs[2].meta.draftId, "1:draft:abc");
});

test("mail tabs: normalize drops unsaved drafts, stale kinds and bad entries", () => {
  const normalized = normalizeSerializedState({
    version: 1,
    activeId: "gone",
    tabs: [
      { id: "mailbox", kind: "mailbox", title: "x", pinned: false, closable: true },
      { id: "u", kind: "compose", title: "x", meta: { accountId: "1", draftId: null } },
      { id: "bad", kind: "bogus", title: "x" },
      { id: "t", kind: "thread", title: "x", meta: { accountId: "1" } },
      { id: "t2", kind: "thread", title: "x", meta: { accountId: "1", threadId: "th" } },
    ],
  });
  assert.deepEqual(normalized.tabs.map((tab) => tab.id), ["mailbox", "t2"]);
  assert.equal(normalized.activeId, null, "an active id that was dropped is cleared");
  assert.equal(normalized.tabs[0].pinned, true, "the Mailbox is always pinned");
  assert.equal(normalized.tabs[0].closable, false);
});

test("mail tabs: shouldPersist excludes unsaved compose tabs", () => {
  const base = { pinned: false, closable: true, dirty: false, badge: null, status: "idle" };
  assert.equal(shouldPersist({ ...base, id: "m", kind: "mailbox", title: "Mailbox", meta: {} }), true);
  assert.equal(
    shouldPersist({ ...base, id: "t", kind: "thread", title: "Thread", meta: { accountId: "1", threadId: "th" } }),
    true,
  );
  assert.equal(
    shouldPersist({ ...base, id: "c", kind: "compose", title: "New", meta: { accountId: "1", draftId: null } }),
    false,
    "unsaved drafts stay in memory",
  );
  assert.equal(
    shouldPersist({ ...base, id: "c", kind: "compose", title: "Draft", meta: { accountId: "1", draftId: "1:draft:a" } }),
    true,
  );
  assert.equal(
    shouldPersist({ ...base, id: "t", kind: "thread", title: "Thread", meta: { accountId: "1" } }),
    false,
    "a thread tab without an id is not durable",
  );
});

test("mail tabs: sanitizeMeta keeps ids and drops content", () => {
  assert.deepEqual(
    sanitizeMeta({ accountId: "1", threadId: "th", draftId: null, subject: "x", body: "y", mode: "reply" }),
    { accountId: "1", threadId: "th", draftId: null, mode: "reply" },
  );
  assert.equal(sanitizeMeta({ mode: "nonsense" }), undefined);
});

test("mail tabs: pinned Mailbox is not closable; thread dedupe reuses the tab", async () => {
  let seq = 0;
  const store = createMailTabs({ storage: null, idGenerator: () => `tab_${++seq}` });
  store.open({ id: "mailbox", kind: "mailbox", title: "Mailbox", pinned: true, closable: false });
  assert.deepEqual(await store.close("mailbox"), { ok: false, reason: "pinned" });
  assert.equal(store.get("mailbox").pinned, true);

  const first = store.open({ kind: "thread", dedupeKey: "thread:one", title: "One" });
  const again = store.open({ kind: "thread", dedupeKey: "thread:one", title: "Other title" });
  assert.equal(first.ok, true);
  assert.equal(again.ok, true);
  assert.equal(again.reused, true);
  assert.equal(again.tab.id, first.tab.id);
  assert.equal(store.snapshot().tabs.filter((tab) => tab.kind === "thread").length, 1);
});

test("mail tabs: a vetoed close neither captures nor disposes the panel", async () => {
  const store = createMailTabs({ storage: null, canClose: () => false });
  const opened = store.open({ kind: "compose", title: "Draft", dirty: true });
  const events = [];
  const result = await closeMailTab(store, opened.tab.id, {
    capture: () => {
      events.push("capture");
      return "handle";
    },
    dispose: () => events.push("dispose"),
  });
  assert.deepEqual(result, { ok: false, reason: "vetoed" });
  // The capture is deliberately before the await; dispose only on a real close.
  assert.deepEqual(events, ["capture"]);
  assert.ok(store.get(opened.tab.id), "vetoed tab remains open");
});

test("mail tabs: close captures the panel before the async veto yields", async () => {
  const events = [];
  let release;
  const store = createMailTabs({
    storage: null,
    canClose: async () => {
      events.push("canClose:start");
      await new Promise((resolve) => (release = resolve));
      events.push("canClose:end");
      return true;
    },
  });
  const opened = store.open({ kind: "compose", title: "Draft", dirty: true });
  const pending = closeMailTab(store, opened.tab.id, {
    capture: () => {
      events.push("capture");
      return { panel: "panel" };
    },
    dispose: (handle) => events.push(`dispose:${handle.panel}`),
  });
  // The capture must already have run while the veto is waiting.
  assert.deepEqual(events, ["capture", "canClose:start"]);
  release();
  const result = await pending;
  assert.equal(result.ok, true);
  assert.deepEqual(events, ["capture", "canClose:start", "canClose:end", "dispose:panel"]);
});

test("mail tabs: beforeunload fires only when a tab is dirty", () => {
  const listeners = new Set();
  const target = {
    addEventListener: (type, listener) => listeners.add(listener),
    removeEventListener: (type, listener) => listeners.delete(listener),
  };
  const store = createMailTabs({ storage: null });
  const opened = store.open({ kind: "compose", title: "Draft", dirty: false });
  const remove = installBeforeUnload(store, target);
  const event = () => {
    let prevented = false;
    return { preventDefault: () => (prevented = true), get prevented() {
      return prevented;
    } };
  };
  const clean = event();
  for (const listener of listeners) listener(clean);
  assert.equal(clean.prevented, false);

  store.update(opened.tab.id, { dirty: true });
  const dirty = event();
  for (const listener of listeners) listener(dirty);
  assert.equal(dirty.prevented, true);

  remove();
  assert.equal(listeners.size, 0);
});

test("mail tabs: shortcuts use physical keys and reject extra modifiers", () => {
  assert.deepEqual(mailTabsShortcut({ altKey: true, shiftKey: true, code: "KeyW" }), { type: "close" });
  assert.deepEqual(mailTabsShortcut({ altKey: true, shiftKey: true, code: "BracketLeft" }), { type: "prev" });
  assert.deepEqual(mailTabsShortcut({ altKey: true, shiftKey: true, code: "BracketRight" }), { type: "next" });
  assert.deepEqual(mailTabsShortcut({ altKey: true, shiftKey: true, code: "Digit3" }), { type: "activate", index: 3 });
  assert.equal(mailTabsShortcut({ altKey: true, shiftKey: true, code: "Digit0" }), null);
  assert.equal(mailTabsShortcut({ altKey: true, shiftKey: false, code: "KeyW" }), null);
  assert.equal(mailTabsShortcut({ altKey: true, shiftKey: true, ctrlKey: true, code: "KeyW" }), null);
});
