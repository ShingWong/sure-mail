// Browser acceptance for the multi-tab Mail workspace: the real app in
// headless Chromium against REAL core.wasm + REAL relay + fixture MockIMAP +
// MockSMTP + the OPFS store worker. Covers the pinned Mailbox, thread dedupe,
// the three dirty-compose close paths, send, Space preservation, reload
// persistence/privacy, and the mobile tab-overflow sheet.
//
// Env-gated so `npm test` stays offline by default:
//
//   SURE_MAIL_BROWSER_E2E=1 node --test test/browser-app.test.mjs
//
// Requires dist-web/ (npm run build:web).
import { test } from "node:test";
import assert from "node:assert/strict";
import { starttlsLoginScripts } from "../../host-node/test/mock-imap.mjs";
import { bootFixtureApp } from "./app-harness.mjs";
import { armFixtureFolders } from "./fixture-mailbox.mjs";

const enabled = process.env.SURE_MAIL_BROWSER_E2E === "1";

/** Arm the two IMAP connections the shared send flow opens after the send. */
function armSendScripts(mock) {
  starttlsLoginScripts(mock);
  mock.script(
    /LIST "" "\*"/,
    [
      `* LIST (\\HasNoChildren) "/" "INBOX"`,
      `* LIST (\\HasNoChildren \\Sent) "/" "Sent"`,
      `{tag} OK LIST done`,
    ].join("\r\n") + "\r\n",
  );
  starttlsLoginScripts(mock);
  mock.script(/APPEND "Sent"/, "{tag} OK [APPENDUID 900 77] done\r\n");
}

const activePanel = (page) => page.locator(".sure-tabs__panel:not([hidden])");
const composePanel = (page) => activePanel(page).locator(".sure-mail-compose");

async function openCompose(page) {
  await page.locator('button[title="Compose (c)"]:visible').first().click();
  await composePanel(page).waitFor({ state: "visible" });
}

async function fillCompose(page, { to = "", subject = "", body = "" } = {}) {
  if (to) await page.locator(".sure-tabs__panel:not([hidden]) .sure-mail-compose__to").fill(to);
  if (subject) await page.locator(".sure-tabs__panel:not([hidden]) .sure-mail-compose__subject-input").fill(subject);
  if (body) await page.locator(".sure-tabs__panel:not([hidden]) .sure-mail-compose__body").fill(body);
}

async function closeComposeWithDialog(page) {
  await composePanel(page).locator('button:text-is("Close")').click();
  await page.locator("dialog.sure-mail-app__dirty[open]").waitFor({ state: "visible" });
}

async function draftsFromStore(page) {
  return page.evaluate(async () => {
    const app = window.sureMail;
    const account = Number(app.accounts[0].id);
    const opId = app.host.startOp("store.query", {
      store: `account:${account}`,
      query: "drafts",
      args: { account, limit: 50 },
    });
    const status = await app.host.drive(opId, { timeoutMs: 15000 });
    return status.result?.rows ?? [];
  });
}

async function tabSnapshot(page) {
  return page.evaluate(() => window.sureMail.tabSnapshot);
}

test("mail tabs e2e: pinned mailbox, thread dedupe, dirty close, send, spaces, reload, mobile", { skip: !enabled, timeout: 300000 }, async (t) => {
  const { page, errors, mock, smtp } = await bootFixtureApp(t);
  await page.setViewportSize({ width: 1280, height: 800 });

  // 0. The pinned Mailbox is the only initial document and cannot be closed.
  let snap = await tabSnapshot(page);
  assert.equal(snap.tabs.length, 1);
  assert.equal(snap.tabs[0].id, "mailbox");
  assert.equal(snap.tabs[0].pinned, true);
  assert.equal(snap.tabs[0].closable, false);
  assert.equal(await page.locator('.sure-tab[data-pinned="true"] .sure-tab__close').count(), 0);
  await page.evaluate(() => window.sureMail.closeTab("mailbox"));
  snap = await tabSnapshot(page);
  assert.equal(snap.tabs.length, 1, "the pinned Mailbox refuses to close");

  // 1. Thread tabs dedupe by conversation and render the whole thread.
  await page.evaluate(() => {
    window.sureMail.openThreadAt(0);
    window.sureMail.openThreadAt(0); // must focus the existing tab, not open a second
  });
  await page.waitForFunction(() => window.sureMail.tabSnapshot.tabs.filter((tab) => tab.kind === "thread").length === 1);
  await page.locator(".sure-mail-app__thread-list .sure-mail-app__thread-message").first().waitFor({ state: "visible" });
  snap = await tabSnapshot(page);
  assert.equal(snap.tabs.length, 2, "one Mailbox + one deduped thread");
  const firstThreadId = snap.tabs.find((tab) => tab.kind === "thread").id;
  assert.equal(snap.activeId, firstThreadId, "the thread tab is active");
  assert.match(await page.locator(".sure-mail-app__thread-list").innerText(), /Billing notification|Security alert|Q4 planning|PR #482|statement|Pictures/);

  // A different thread opens a second thread tab.
  await page.evaluate(() => window.sureMail.openThreadAt(1));
  await page.waitForFunction(() => window.sureMail.tabSnapshot.tabs.filter((tab) => tab.kind === "thread").length === 2);
  snap = await tabSnapshot(page);
  const secondThreadId = snap.tabs.filter((tab) => tab.kind === "thread" && tab.id !== firstThreadId)[0].id;
  await page.evaluate((id) => window.sureMail.closeTab(id), secondThreadId);
  await page.waitForFunction(() => window.sureMail.tabSnapshot.tabs.filter((tab) => tab.kind === "thread").length === 1);
  assert.equal(await page.locator(`#panel-${secondThreadId}`).count(), 0, "a closed thread panel is removed");

  // 2. Switching Spaces hides Mail; it never disposes its inner tabs.
  await page.evaluate(() => window.sureMail.setSpace("addressbook"));
  assert.equal(await page.locator(".sure-mail-app__space--mail").isVisible(), false);
  assert.equal(await page.locator(".sure-mail-app__space--other").isVisible(), true);
  assert.equal((await tabSnapshot(page)).tabs.length, 2, "tabs survive a Space switch");
  await page.evaluate(() => window.sureMail.setSpace("mail"));
  assert.equal(await page.locator(".sure-mail-app__space--mail").isVisible(), true);
  assert.equal(await page.locator(".sure-mail-app__thread-list").isVisible(), true);
  await page.evaluate((id) => window.sureMail.closeTab(id), firstThreadId);
  await page.waitForFunction(() => window.sureMail.tabSnapshot.tabs.length === 1);

  // 3a. Dirty Compose -> Cancel (button) keeps the tab and the edits.
  await openCompose(page);
  await fillCompose(page, { to: "bob@example.com", subject: "Draft cancel", body: "Never mind." });
  await page.waitForFunction(() => window.sureMail.tabSnapshot.hasDirty === true);
  await closeComposeWithDialog(page);
  await page.locator('.sure-mail-app__dirty button:text-is("Cancel")').click();
  await page.waitForFunction(() => document.querySelector("dialog.sure-mail-app__dirty") === null);
  assert.equal((await tabSnapshot(page)).hasDirty, true);
  assert.equal(await composePanel(page).isVisible(), true, "Cancel keeps the compose document open");

  // Escape in the dirty dialog means Cancel, never Discard.
  await closeComposeWithDialog(page);
  await page.keyboard.press("Escape");
  await page.waitForFunction(() => document.querySelector("dialog.sure-mail-app__dirty") === null);
  assert.equal((await tabSnapshot(page)).hasDirty, true);

  // 3b. Discard an unsaved compose: the tab closes and no draft row exists.
  await closeComposeWithDialog(page);
  await page.locator('.sure-mail-app__dirty button:text-is("Discard")').click();
  await page.waitForFunction(() => window.sureMail.tabSnapshot.tabs.length === 1);
  assert.deepEqual(await draftsFromStore(page), [], "an unsaved draft leaves no row behind");

  // 4. Save draft -> reopen from Drafts -> update in place -> Discard deletes it.
  await openCompose(page);
  await fillCompose(page, { to: "alex@example.com", subject: "Budget review", body: "Numbers attached." });
  await closeComposeWithDialog(page);
  await page.locator('.sure-mail-app__dirty button:text-is("Save draft")').click();
  await page.waitForFunction(() => window.sureMail.tabSnapshot.tabs.length === 1);
  let drafts = await draftsFromStore(page);
  assert.equal(drafts.length, 1, "Save draft stored exactly one draft");
  assert.equal(drafts[0].subject, "Budget review");

  await page.click('.sure-mail-tree__item[data-path="Drafts"]');
  await page.waitForFunction(() => window.sureMail.draftList.length === 1);
  await page.locator(".sure-mail-app__draft-row").first().click();
  await composePanel(page).waitFor({ state: "visible" });
  assert.equal(await page.locator(".sure-tabs__panel:not([hidden]) .sure-mail-compose__subject-input").inputValue(), "Budget review");
  assert.equal((await tabSnapshot(page)).hasDirty, false, "a restored saved draft is clean");
  await page.locator(".sure-tabs__panel:not([hidden]) .sure-mail-compose__subject-input").fill("Budget review v2");
  await page.waitForFunction(() => window.sureMail.tabSnapshot.hasDirty === true);
  await composePanel(page).locator('button:text-is("Save draft")').click();
  await page.waitForFunction(() => window.sureMail.tabSnapshot.hasDirty === false);
  drafts = await draftsFromStore(page);
  assert.equal(drafts.length, 1, "saving again updates the same draft instead of duplicating it");
  assert.equal(drafts[0].subject, "Budget review v2");

  await page.locator(".sure-tabs__panel:not([hidden]) .sure-mail-compose__subject-input").fill("Discard me");
  await page.waitForFunction(() => window.sureMail.tabSnapshot.hasDirty === true);
  await closeComposeWithDialog(page);
  await page.locator('.sure-mail-app__dirty button:text-is("Discard")').click();
  await page.waitForFunction(() => window.sureMail.tabSnapshot.tabs.length === 1);
  assert.deepEqual(await draftsFromStore(page), [], "Discard deletes an already-saved draft");

  // 5. Send: a saved draft is marked sent and the compose tab force-closes.
  await page.click('.sure-mail-tree__item[data-path="INBOX"]');
  await page.waitForFunction(() => window.sureMail.messageList.length > 0);
  await openCompose(page);
  await fillCompose(page, { to: "bob@example.com", subject: "Greetings", body: "Body of the outbound message." });
  await composePanel(page).locator('button:text-is("Save draft")').click();
  await page.waitForFunction(() => window.sureMail.tabSnapshot.hasDirty === false);
  armSendScripts(mock);
  await composePanel(page).locator('button:text-is("Send")').click();
  await page.waitForFunction(() => window.sureMail.tabSnapshot.tabs.length === 1, { timeout: 60000 });
  assert.equal(smtp.messages.length, 1, "SMTP DATA payload reached MockSMTP");
  assert.match(smtp.messages[0], /Subject: Greetings/);
  assert.ok(
    mock.received.some((line) => /APPEND "Sent"/.test(line)),
    "the browser filed the sent copy to Sent",
  );
  drafts = await draftsFromStore(page);
  assert.equal(drafts.length, 1, "the sent draft row is retained for audit");
  assert.equal(drafts[0].status, "sent", "send calls draft_mark_sent");
  assert.equal(drafts[0].message_id?.length > 0, true);

  // 6. Reload persistence: saved thread + saved draft restore; unsaved draft
  // does not, and no real subject is ever written to storage.
  await page.click('.sure-mail-tree__item[data-path="INBOX"]');
  await page.waitForFunction(() => window.sureMail.messageList.length > 0);
  await page.evaluate(() => window.sureMail.openThreadAt(0));
  await page.waitForFunction(() => window.sureMail.tabSnapshot.tabs.some((tab) => tab.kind === "thread"));
  await openCompose(page);
  await fillCompose(page, { to: "mom@example.com", subject: "Persisted draft", body: "Please keep this." });
  await composePanel(page).locator('button:text-is("Save draft")').click();
  await page.waitForFunction(() => window.sureMail.tabSnapshot.hasDirty === false);
  await openCompose(page);
  await fillCompose(page, { subject: "Transient unsaved" });
  snap = await tabSnapshot(page);
  const persistedDraft = snap.tabs.find((tab) => tab.kind === "compose" && tab.meta?.draftId);
  const transient = snap.tabs.find((tab) => tab.kind === "compose" && tab.meta?.draftId === null);
  assert.ok(persistedDraft && transient, "both a saved and an unsaved compose tab are open");
  const persistedThread = snap.tabs.find((tab) => tab.kind === "thread");
  await page.locator(`#tab-${persistedDraft.id}`).click();
  await page.waitForFunction((id) => window.sureMail.tabSnapshot.activeId === id, persistedDraft.id);

  const stored = await page.evaluate(() => sessionStorage.getItem("sure-mail.tabs.v1"));
  assert.ok(stored, "sessionStorage carries the tab state");
  assert.equal(stored.includes("Persisted draft"), false, "a compose subject is never persisted");
  assert.equal(stored.includes("Transient unsaved"), false, "an unsaved compose tab is not persisted");
  assert.equal(stored.includes(persistedThread.title), false, "a thread subject is never persisted");
  assert.match(stored, /"title":"Draft"/);
  assert.match(stored, /"title":"Thread"/);

  // Reload: activation lists folders again, then restore rehydrates titles.
  armFixtureFolders(mock);
  await page.reload({ waitUntil: "load" });
  await page.waitForFunction(() => document.documentElement.dataset.booted === "true", { timeout: 60000 });
  await page.waitForFunction(() => window.sureMail?.folder !== null, { timeout: 30000 });
  await page.waitForFunction((id) => window.sureMail.tabSnapshot.tabs.some((tab) => tab.id === id), persistedDraft.id);
  snap = await tabSnapshot(page);
  assert.deepEqual(snap.tabs.map((tab) => tab.kind).sort(), ["compose", "mailbox", "thread"]);
  const restoredCompose = snap.tabs.find((tab) => tab.kind === "compose");
  assert.equal(restoredCompose.title, "Persisted draft", "the compose title is rehydrated from the store");
  assert.equal(restoredCompose.dirty, false);
  assert.equal(snap.tabs.some((tab) => tab.meta?.draftId === null), false, "the unsaved draft did not return");
  assert.equal(
    snap.tabs.some((tab) => tab.meta?.threadId === persistedThread.meta.threadId),
    true,
    "the saved thread returned",
  );
  assert.notEqual(snap.tabs.find((tab) => tab.kind === "thread").title, "Thread", "the thread title is rehydrated");
  assert.equal(await page.locator('.sure-tab[data-pinned="true"] .sure-tab__close').count(), 0);
  const storedAfter = await page.evaluate(() => sessionStorage.getItem("sure-mail.tabs.v1"));
  assert.equal(storedAfter.includes("Persisted draft"), false, "restore still writes neutral titles");

  // 7. Mobile + landscape overflow sheet stays inside the visual viewport.
  for (const size of [{ width: 390, height: 844 }, { width: 844, height: 390 }]) {
    await page.setViewportSize(size);
    await page.locator(".sure-mail-app__tabs-overflow").click();
    const sheet = page.locator("dialog.sure-mail-app__tabsheet[open]");
    await sheet.waitFor({ state: "visible" });
    const box = await sheet.boundingBox();
    assert.ok(box, "the overflow sheet has a box");
    assert.ok(box.x >= -1 && box.y >= -1, `${size.width}x${size.height}: sheet starts inside the viewport`);
    assert.ok(box.x + box.width <= size.width + 1, `${size.width}x${size.height}: sheet right edge fits`);
    assert.ok(box.y + box.height <= size.height + 1, `${size.width}x${size.height}: sheet bottom edge fits`);
    const overflow = await page.evaluate(() => {
      const el = document.querySelector("dialog.sure-mail-app__tabsheet");
      return {
        page: document.documentElement.scrollWidth,
        viewport: window.innerWidth,
        sheet: el?.scrollWidth ?? 0,
        client: el?.clientWidth ?? 0,
      };
    });
    assert.ok(overflow.page <= overflow.viewport, `${size.width}x${size.height}: page has no horizontal overflow`);
    assert.ok(overflow.sheet <= overflow.client + 1, `${size.width}x${size.height}: sheet has no horizontal overflow`);
    await page.locator("dialog.sure-mail-app__tabsheet").evaluate((el) => el.close());
    await page.waitForFunction(() => document.querySelector("dialog.sure-mail-app__tabsheet")?.open !== true);
  }
  await page.setViewportSize({ width: 1280, height: 800 });

  // 8. Non-Mail Spaces keep their placeholder and never disturb Mail tabs.
  const beforeSpaces = (await tabSnapshot(page)).tabs.length;
  await page.evaluate(() => window.sureMail.setSpace("calendar"));
  assert.equal(await page.locator(".sure-mail-app__space--mail").isVisible(), false);
  assert.match(await page.locator(".sure-mail-app__space--other").innerText(), /Calendar is not part of this build/);
  assert.equal((await tabSnapshot(page)).tabs.length, beforeSpaces);
  await page.evaluate(() => window.sureMail.setSpace("mail"));
  assert.equal(await page.locator(".sure-mail-app__space--mail").isVisible(), true);

  assert.deepEqual(errors, [], `page errors: ${errors.join("; ")}`);
});
