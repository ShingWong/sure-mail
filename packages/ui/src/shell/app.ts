// The app shell: a three-pane mail client (folders | list | reading) built
// from h() factories and plain DOM. All data flows through the core via the
// store wrappers in ../store — this class only holds view state (selection,
// search mode, spaces, multi-select) and wires events.
//
// The Mail space is a document workspace: the outer Spaces bar switches whole
// spaces, and inside Mail a pinned Mailbox tab plus thread/compose tabs keep
// independent state. sure-ui's headless tab store owns ordering/dedupe; the
// shell owns panels and disposes them before/after close as required.
import type { MailHost } from "@shing.wong/sure-mail-host-web";
import { sendComposed } from "@shing.wong/sure-mail-flows";
import { tablistKeyAction } from "@shing.wong/sure-ui/tabs";
import { DEFAULT_SKIN_ID, applySkin, getSkin, type Skin } from "../skin/index.ts";
import { runOp, describeStatus } from "../store/core.ts";
import {
  formatAddresses,
  formatDate,
  formatFullDate,
  toAccount,
  toDraft,
  type AccountRow,
  type DraftRow,
  type FolderRow,
  type MessageBody,
  type MessageRow,
  type ThreadMessage,
  type ThreadSummary,
} from "../store/rows.ts";
import {
  publish,
  accountStore,
  folderStore,
  deleteDraft,
  listDrafts,
  loadDraft,
  loadMessageBody,
  loadThread,
  markDraftSent,
  messageStore,
  saveDraft,
  searchMessages,
  REGISTRY,
  type CoreEntityStore,
} from "../store/stores.ts";
import {
  actionBar,
  avatar,
  createSettingsDialog,
  createTabBar,
  type SettingsDialog,
  type ThemeChoice,
  type UpdateInfo,
  type SettingsAccount,
  type AccountSaveResult,
} from "./chrome.ts";
import { createComposeTab, type ComposeFields, type ComposeTab } from "./compose.ts";
import { renderFolderTree } from "./folders.ts";
import { h, replaceChildren } from "./h.ts";
import { icon } from "./icons.ts";
import { renderMessageList, scrollSelectedIntoView } from "./list.ts";
import { loadColumns, saveColumns, type ColumnState } from "./columns.ts";
import { installPaneResizer, loadPanes, type PaneResizer } from "./panes.ts";
import { renderReading } from "./reading.ts";
import {
  closeMailTab,
  createMailTabs,
  installBeforeUnload,
  mailTabsShortcut,
  MAILBOX_DEDUPE_KEY,
  MAILBOX_TAB_ID,
  type MailTabMeta,
  type MailTabRecord,
  type MailTabStore,
} from "./mail-tabs.ts";

import type { AccountInput } from "./chrome.ts";
export type { AccountInput } from "./chrome.ts";

export interface MailAppOptions {
  skinId?: string;
  theme?: ThemeChoice;
  /** First-run form prefill (e.g. from `?host=…&port=…` query params). */
  prefill?: Partial<AccountInput>;
}

export type SpaceId = "mail" | "addressbook" | "calendar" | "tasks";

const SPACES: { id: SpaceId; label: string; icon: "mail" | "person" | "calendar" | "tasks" }[] = [
  { id: "mail", label: "Mail", icon: "mail" },
  { id: "addressbook", label: "Address Book", icon: "person" },
  { id: "calendar", label: "Calendar", icon: "calendar" },
  { id: "tasks", label: "Tasks", icon: "tasks" },
];

interface Elements {
  top: HTMLElement;
  rail: HTMLElement;
  railBody: HTMLElement;
  list: HTMLElement;
  listHead: HTMLElement;
  listBody: HTMLElement;
  readToolbar: HTMLElement;
  readScroll: HTMLElement;
  status: HTMLElement;
  search: HTMLInputElement;
  selection: HTMLElement;
  tabBar: ReturnType<typeof createTabBar>;
  settings: SettingsDialog;
  mailSpace: HTMLElement;
  otherSpace: HTMLElement;
  mailbox: HTMLElement;
  tabPanels: HTMLElement;
  tabStrip: HTMLElement;
  tabsOverflow: HTMLButtonElement;
  tabSheet: HTMLDialogElement;
  tabSheetList: HTMLElement;
}

interface TabPanel {
  el: HTMLElement;
  dispose(): void;
}

interface ThreadData {
  thread: ThreadSummary;
  messages: ThreadMessage[];
}

export class MailApp {
  readonly host: MailHost;
  private readonly root: HTMLElement;
  private skin: Skin;
  private theme: ThemeChoice;
  private readonly prefill: Partial<AccountInput>;

  private readonly accountsStore: CoreEntityStore<AccountRow>;
  private accountRows: AccountRow[] = [];
  private account: AccountRow | null = null;
  private folders: FolderRow[] = [];
  private selectedFolder: string | null = null;
  private messages: MessageRow[] = [];
  private drafts: DraftRow[] = [];
  private selectedIndex = -1;
  private readonly selectedIds = new Set<string>();
  private space: SpaceId = "mail";
  private body: MessageBody | null = null;
  private mode: "folder" | "search" | "drafts" = "folder";
  private searchQuery = "";
  private busy = false;
  /** The sync op while one runs: the status line shows its progress and can cancel it. */
  private syncOp = -1;
  private syncProgress: { phase: string; folder: string; done: number; total: number } | null = null;
  private syncTimer: ReturnType<typeof setInterval> | null = null;
  /** Adjustable list columns; off unless the user turns them on. */
  private columns: ColumnState = loadColumns();
  /** Dividers between the panes; the skins' widths are the default. */
  private panes: PaneResizer | null = null;
  private readonly els: Elements;

  // -- inner Mail tabs ------------------------------------------------------
  private readonly tabs: MailTabStore;
  private readonly panels = new Map<string, TabPanel>();
  private readonly composeTabs = new Map<string, ComposeTab>();
  private readonly threadData = new Map<string, ThreadData>();
  private readonly unsubscribeTabs: () => void;
  private readonly removeBeforeUnload: () => void;
  private composeSeq = 0;
  private sessionRestored = false;

  constructor(host: MailHost, root: HTMLElement, options: MailAppOptions = {}) {
    this.host = host;
    this.root = root;
    this.prefill = options.prefill ?? {};
    this.skin = getSkin(options.skinId ?? DEFAULT_SKIN_ID);
    this.theme = options.theme ?? "auto";
    this.accountsStore = accountStore(host);
    this.tabs = createMailTabs({
      maxTabs: 16,
      canClose: (tab) => this.confirmTabClose(tab),
    });
    this.els = this.mount();
    this.unsubscribeTabs = this.tabs.subscribe(() => this.renderTabs());
    this.removeBeforeUnload = installBeforeUnload(this.tabs, window);
    this.ensureMailboxTab();
    if (this.tabs.snapshot().activeId === null) this.tabs.activate(MAILBOX_TAB_ID);
    this.renderTabs();
    this.renderListHead();
    this.renderReadToolbar();
    this.renderReading();
    this.applySkin(this.skin.id);
    this.applyTheme(this.theme);
    // After the skin is applied: the grid template it installed is what the
    // grips measure against.
    this.panes = installPaneResizer(this.root, this.els.rail, this.els.list, loadPanes());
  }

  // -- lifecycle ------------------------------------------------------------

  async start(): Promise<void> {
    await this.host.storeClient?.ready();
    await this.host.ensureSchema(REGISTRY);
    await this.refreshAccounts();
    this.installKeyboard();
    this.installThemeWatcher();
    if (this.accountRows.length === 0) {
      // A persisted document needs an account/store to rehydrate. Without one,
      // drop everything but the pinned Mailbox rather than leave dead tabs.
      for (const tab of this.tabs.snapshot().tabs) {
        if (tab.id !== MAILBOX_TAB_ID) await this.requestClose(tab.id, { force: true });
      }
      this.renderFirstRun();
      this.renderStatus("Add an account to begin.");
      return;
    }
    await this.activateAccount(this.accountRows[0]);
    await this.restoreTabs();
  }

  destroy(): void {
    this.unsubscribeTabs();
    this.removeBeforeUnload();
    if (this.els.tabSheet.open) this.els.tabSheet.close();
    for (const [id, panel] of this.panels) {
      this.composeTabs.get(id)?.dispose();
      panel.dispose();
    }
    this.panels.clear();
    this.composeTabs.clear();
    this.panes?.destroy();
    this.host.close();
  }

  // -- public view state (also the browser-test handle) ---------------------

  get skinId(): string {
    return this.skin.id;
  }

  get themeChoice(): ThemeChoice {
    return this.theme;
  }

  get activeSpace(): SpaceId {
    return this.space;
  }

  get accounts(): AccountRow[] {
    return this.accountRows;
  }

  get currentAccount(): AccountRow | null {
    return this.account;
  }

  get folder(): string | null {
    return this.selectedFolder;
  }

  get messageList(): MessageRow[] {
    return this.messages;
  }

  get draftList(): DraftRow[] {
    return this.drafts;
  }

  get activeMessage(): MessageRow | null {
    return this.messages[this.selectedIndex] ?? null;
  }

  get reading(): MessageBody | null {
    return this.body;
  }

  get searching(): boolean {
    return this.mode === "search";
  }

  get selectionCount(): number {
    return this.selectedIds.size;
  }

  get tabSnapshot(): ReturnType<MailTabStore["snapshot"]> {
    return this.tabs.snapshot();
  }

  // -- actions --------------------------------------------------------------

  setSkin(id: string): void {
    this.applySkin(id);
    this.renderMessageList();
  }

  setTheme(theme: ThemeChoice): void {
    this.theme = theme;
    this.applyTheme(theme);
  }

  openSettings(): void {
    this.els.settings.open();
  }

  async addAccount(input: AccountInput): Promise<AccountSaveResult> {
    const account: Record<string, unknown> = {
      address: input.address,
      host: input.host,
      port: input.port,
      tls: true, // D13: transport is socket_type; plaintext is never produced
      socket_type: input.socketType,
      user: input.user || input.address,
      password: input.password,
    };
    if (input.smtpHost) account.smtp_host = input.smtpHost;
    if (input.smtpPort) account.smtp_port = input.smtpPort;
    if (input.smtpSocketType) account.smtp_socket_type = input.smtpSocketType;
    const id = this.host.accountAdd(account);
    if (id <= 0) throw new Error(`account was rejected (${id})`);
    await this.host.flush();
    await this.refreshAccounts();
    const created = this.accountRows.find((a) => a.id === String(id)) ?? this.accountRows[0];
    return this.activateAccount(created);
  }

  /** Full registry rows, not the shell's slim AccountRow: editing must keep
   *  fields the form does not show (password, socket types, setup source). */
  private accountSettings(): SettingsAccount[] {
    const rows = this.host.accountList() as Array<Record<string, unknown>>;
    return rows.map((a) => ({
      id: String(a.id ?? ""),
      address: String(a.address ?? ""),
      host: String(a.host ?? ""),
      port: Number(a.port ?? 993),
      user: String(a.user ?? a.address ?? ""),
      socketType: a.socket_type === "starttls" ? "starttls" : "tls",
      ...(typeof a.smtp_host === "string" && a.smtp_host ? { smtpHost: a.smtp_host } : {}),
      ...(a.smtp_port !== undefined ? { smtpPort: Number(a.smtp_port) } : {}),
      smtpSocketType: a.smtp_socket_type === "starttls" ? "starttls" : "tls",
    }));
  }

  async updateAccount(id: string, input: AccountInput): Promise<AccountSaveResult> {
    const rows = this.host.accountList() as Array<Record<string, unknown>>;
    const current = rows.find((a) => String(a.id) === id);
    if (!current) throw new Error(`account ${id} no longer exists`);
    // account_update replaces the whole record, so merge over the full row.
    const merged: Record<string, unknown> = { ...current, id: Number(id) };
    merged.address = input.address;
    merged.host = input.host;
    merged.port = input.port;
    merged.user = input.user;
    merged.tls = true;
    merged.socket_type = input.socketType;
    if (input.password) merged.password = input.password;
    if (input.smtpHost) merged.smtp_host = input.smtpHost;
    if (input.smtpPort) merged.smtp_port = input.smtpPort;
    if (input.smtpSocketType) merged.smtp_socket_type = input.smtpSocketType;
    const rc = this.host.accountUpdate(Number(id), merged);
    if (rc < 0) throw new Error(`cannot update account ${id} (${rc})`);
    await this.host.flush();
    await this.refreshAccounts();
    const updated = this.accountRows.find((a) => a.id === id);
    return updated ? this.activateAccount(updated) : { ok: true, folders: 0 };
  }

  async removeAccount(id: string): Promise<void> {
    const rc = this.host.accountRemove(Number(id));
    if (rc < 0) throw new Error(`cannot remove account ${id} (${rc})`);
    await this.host.flush();
    const wasActive = this.account?.id === id;
    await this.refreshAccounts();
    if (wasActive) {
      this.account = null;
      if (this.accountRows.length > 0) await this.activateAccount(this.accountRows[0]);
      else this.renderFirstRun();
    }
  }

  async openFolder(path: string): Promise<void> {
    if (!this.account) return;
    this.searchQuery = "";
    this.els.search.value = "";
    this.selectedFolder = path;
    this.selectedIds.clear();
    const folder = this.folders.find((f) => f.path === path);
    if (isDraftsFolder(folder)) {
      this.mode = "drafts";
      this.drafts = (await listDrafts(this.host, Number(this.account.id), 100, "draft")).map(toDraft);
      this.messages = [];
      this.selectedIndex = -1;
      this.body = null;
      this.renderFolderTree();
      this.renderMessageList();
      this.renderReading();
      this.renderStatus(`${this.drafts.length} draft${this.drafts.length === 1 ? "" : "s"}`);
      return;
    }
    this.mode = "folder";
    const store = messageStore(this.host, Number(this.account.id), path);
    await store.fetch();
    this.messages = store.items;
    this.drafts = [];
    this.selectedIndex = this.messages.length > 0 ? 0 : -1;
    this.renderFolderTree();
    this.renderMessageList();
    await this.openMessage(this.selectedIndex);
  }

  async runSearch(query: string): Promise<void> {
    if (!this.account) return;
    this.searchQuery = query.trim();
    if (this.searchQuery.length === 0) {
      if (this.selectedFolder) await this.openFolder(this.selectedFolder);
      return;
    }
    this.mode = "search";
    this.messages = await searchMessages(this.host, Number(this.account.id), this.searchQuery);
    this.selectedIndex = this.messages.length > 0 ? 0 : -1;
    this.renderFolderTree();
    this.renderMessageList();
    await this.openMessage(this.selectedIndex);
    this.renderStatus(`${this.messages.length} result${this.messages.length === 1 ? "" : "s"} for “${this.searchQuery}”`);
  }

  async sync(): Promise<void> {
    const account = this.account;
    if (!account) return;
    if (this.syncOp >= 0) return; // already running; the status line offers Cancel
    const folder = this.selectedFolder;
    const args = folder ? { account: Number(account.id), folder } : { account: Number(account.id) };
    const opId = this.host.startOp("imap.sync", args);
    if (opId < 0) {
      this.renderStatus(`Sync could not start (${opId})`);
      return;
    }
    this.syncOp = opId;
    this.syncProgress = null;
    this.setBusy(true);
    // A full sync downloads bodies for every folder and takes minutes. Poll the
    // op's progress so the line moves, and give the user a way out: an op with
    // no progress and no cancel is indistinguishable from a hang.
    this.syncTimer = setInterval(() => {
      const status = this.host.status(opId);
      this.syncProgress = status.progress ?? null;
      this.renderStatus();
    }, 500);
    let failure: string | null = null;
    try {
      const status = await this.host.drive(opId, { timeoutMs: 600000 });
      if (status.state === "cancelled") {
        failure = "Sync cancelled";
      } else if (status.state !== "done") {
        throw new Error(describeStatus(status));
      } else {
        // The sync already wrote the folder list; re-read it instead of paying
        // for a second LIST (and instead of replacing the whole account view).
        const store = folderStore(this.host, Number(account.id));
        await store.fetch();
        this.folders = store.items;
        const target =
          folder && this.folders.some((f) => f.path === folder)
            ? folder
            : this.folders.find((f) => /^inbox$/i.test(f.name) || /^inbox$/i.test(f.path))?.path;
        if (target) await this.openFolder(target);
        else this.renderFolderTree();
        this.renderStatus(folder ? `Synced ${folder}` : "Sync complete");
      }
    } catch (err) {
      failure = `Sync failed: ${message(err)}`;
    } finally {
      if (this.syncTimer) clearInterval(this.syncTimer);
      this.syncTimer = null;
      this.syncOp = -1;
      this.syncProgress = null;
      this.busy = false;
      if (failure) this.renderStatus(failure);
      else this.renderStatus();
    }
  }

  /** Stop the running sync: the core closes the connection and the op ends cancelled. */
  cancelSync(): void {
    if (this.syncOp < 0) return;
    this.host.cancel(this.syncOp);
    this.renderStatus("Cancelling…");
  }

  setSpace(id: SpaceId): void {
    this.space = id;
    this.els.tabBar.setActive(id);
    this.root.dataset.space = id;
    this.root.classList.toggle("sure-mail-app--space-mail", id === "mail");
    if (id === "mail") {
      // The Mail space was only hidden: every inner tab is still mounted.
      this.els.mailSpace.hidden = false;
      this.els.otherSpace.hidden = true;
      this.renderFolderTree();
      this.renderMessageList();
      this.renderReading();
      return;
    }
    const label = SPACES.find((s) => s.id === id)?.label ?? id;
    this.els.mailSpace.hidden = true;
    this.els.otherSpace.hidden = false;
    replaceChildren(
      this.els.otherSpace,
      h("div", { class: "sure-mail-app__empty", text: `${label} is not part of this build.` }),
    );
    this.renderStatus(`${label} — not part of this build`);
  }

  /** Compose in a new document tab. */
  openCompose(prefill: Partial<ComposeFields> = {}, meta: Partial<MailTabMeta> = {}): void {
    if (!this.account) {
      this.renderStatus("Add an account before composing.");
      return;
    }
    const opened = this.tabs.open({
      kind: "compose",
      title: prefill.subject?.trim() || "New message",
      meta: { accountId: this.account.id, draftId: null, mode: "new", ...meta },
    });
    if (!opened.ok) {
      this.renderStatus(`Cannot open more than ${opened.maxTabs} tabs.`);
      return;
    }
    this.attachComposeTab(opened.tab.id, prefill);
    this.renderTabs();
  }

  /** Open (or focus) a saved draft from the Drafts folder. */
  async openDraftTab(draftId: string): Promise<void> {
    const existing = this.tabs
      .snapshot()
      .tabs.find((tab) => tab.kind === "compose" && tab.meta?.draftId === draftId);
    if (existing) {
      this.tabs.activate(existing.id);
      return;
    }
    if (!this.account) return;
    const row = await loadDraft(this.host, Number(this.account.id), draftId);
    if (!row) {
      this.renderStatus("That draft no longer exists.");
      if (this.mode === "drafts") await this.refreshDrafts();
      return;
    }
    const draft = toDraft(row);
    this.openCompose(
      {
        to: formatAddresses(draft.toaddrs),
        cc: formatAddresses(draft.ccaddrs),
        subject: draft.subject,
        body: draft.bodyText,
      },
      {
        draftId: draft.id,
        mode: draft.mode,
        inReplyTo: draft.inReplyTo,
        references: draft.references,
      },
    );
  }

  openReply(kind: "reply" | "replyAll" | "forward", message: MessageRow | null = this.activeMessage): void {
    if (!message) return;
    if (kind === "forward") {
      this.openCompose({ subject: `Fwd: ${message.subject}`, body: "" }, { mode: "forward" });
      return;
    }
    this.openCompose(
      {
        to: message.fromaddr,
        subject: /^re:/i.test(message.subject) ? message.subject : `Re: ${message.subject}`,
        body: "",
      },
      { mode: kind },
    );
  }

  /** Open the selected message's conversation in a deduplicated tab. */
  openThreadAt(index: number): void {
    const message = this.messages[index];
    if (!message) return;
    this.openThreadTab(message);
  }

  openDraftById(draftId: string): Promise<void> {
    return this.openDraftTab(draftId);
  }

  closeTab(id: string, force = false): Promise<void> {
    return this.requestClose(id, { force });
  }

  async openMessage(index: number): Promise<void> {
    this.selectedIndex = index;
    const active = this.activeMessage;
    this.renderMessageList();
    scrollSelectedIntoView(this.els.listBody);
    if (!active || !this.account) {
      this.body = null;
      this.renderReading();
      return;
    }
    try {
      this.body = await loadMessageBody(this.host, Number(this.account.id), active.folder, active.uid);
    } catch (err) {
      this.body = null;
      this.renderStatus(`Could not load message: ${message(err)}`);
    }
    this.renderReading();
  }

  toggleSelect(id: string, checked: boolean): void {
    if (checked) this.selectedIds.add(id);
    else this.selectedIds.delete(id);
    this.renderListHead();
  }

  // -- account boot ---------------------------------------------------------

  private async refreshAccounts(): Promise<void> {
    const opId = this.host.startOp("store.query", { store: REGISTRY, query: "accounts" });
    if (opId < 0) throw new Error("could not read the account registry");
    const status = await this.host.drive(opId, { timeoutMs: 15000 });
    if (status.state !== "done") throw new Error("could not read the account registry");
    const rows = ((status.result as { rows?: Record<string, unknown>[] }).rows ?? []);
    // Seed the core's account state exactly like the CLI does on boot.
    this.host.init({ accounts: rows });
    this.accountRows = rows.map(toAccount);
    publish(this.accountsStore, this.accountRows);
  }

  private async activateAccount(account: AccountRow): Promise<AccountSaveResult> {
    this.account = account;
    this.tabs.update(MAILBOX_TAB_ID, { meta: { accountId: account.id } });
    await this.host.ensureSchema(`account:${account.id}`);
    const store = folderStore(this.host, Number(account.id));
    await store.fetch();

    // Ask the server for the folder list, rather than waiting for a sync to
    // walk into each folder. A LIST is one round trip and is also the account
    // verification: it proves the transport, name and password all work.
    let foldersError: string | undefined;
    if (this.host.net.connected) {
      try {
        await runOp(this.host, "imap.folders", { account: Number(account.id) }, 30000);
        await store.fetch();
      } catch (err) {
        foldersError = message(err);
      }
    } else {
      foldersError = "the local mail relay is not connected (run `sure-mail serve --ui`)";
    }
    this.folders = store.items;
    const inbox = this.folders.find((f) => /^inbox$/i.test(f.name) || /^inbox$/i.test(f.path)) ?? this.folders[0];
    if (inbox) {
      await this.openFolder(inbox.path);
    } else {
      this.selectedFolder = null;
      this.messages = [];
      this.drafts = [];
      this.renderFolderTree();
      this.renderMessageList();
      this.renderReading();
    }
    const initials = (this.els.top.querySelector(".sure-mail-app__avatar") as HTMLElement | null);
    if (initials) initials.replaceWith(avatar(account.address));
    if (foldersError) {
      this.renderStatus(`Could not list folders for ${account.address}: ${foldersError}`);
      return { ok: false, error: foldersError, folders: this.folders.length };
    }
    this.renderStatus(
      this.folders.length === 0 ? "No folders returned — press Sync (r) to try again" : undefined,
    );
    return { ok: true, folders: this.folders.length };
  }

  // -- DOM ------------------------------------------------------------------

  private mount(): Elements {
    this.root.classList.add("sure-mail-app", "sure-mail-app--space-mail");
    this.root.dataset.skin = this.skin.id;
    this.root.dataset.space = "mail";

    const search = h("input", {
      class: "sure-mail-search__input",
      type: "search",
      placeholder: "Search mail  (/)",
      "aria-label": "Search mail",
    });

    const settings = createSettingsDialog({
      onSkin: (id) => this.setSkin(id),
      onTheme: (theme) => this.setTheme(theme),
      // Updates are a host concern: the page cannot replace a file or start a
      // process, so these call the loopback endpoints that `serve --ui` runs.
      onCheckUpdate: async () => {
        try {
          const res = await fetch("/__update", { headers: { accept: "application/json" } });
          return (await res.json()) as UpdateInfo;
        } catch {
          return null;
        }
      },
      onDownloadUpdate: async () => {
        try {
          const res = await fetch("/__update/download", {
            method: "POST",
            headers: { "x-sure-mail": "1", accept: "application/json" },
          });
          return (await res.json()) as { ok: boolean; path?: string; error?: string };
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
      },
      onApplyUpdate: async () => {
        try {
          const res = await fetch("/__update/apply", {
            method: "POST",
            headers: { "x-sure-mail": "1", accept: "application/json" },
          });
          return (await res.json()) as { ok: boolean; restarting?: boolean; build?: string; error?: string };
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
      },
      // Account and retention configuration — the GUI surface of the same
      // core ops the CLI verbs drive. No separate browser-local state.
      onListAccounts: () => this.accountSettings(),
      onAddAccount: (input) => this.addAccount(input),
      onUpdateAccount: (id, input) => this.updateAccount(id, input),
      onRemoveAccount: (id) => this.removeAccount(id),
      onRetention: async ({ store, dryRun, policy }) => {
        const op = policy !== undefined ? "retention.policy" : "retention.apply";
        const args: Record<string, unknown> = { store };
        if (policy !== undefined) args.policy = policy;
        if (dryRun !== undefined) args.dryRun = dryRun;
        try {
          return await runOp(this.host, op, args);
        } catch (err) {
          // A disabled policy makes retention.apply refuse to start (op -1),
          // exactly as the CLI reports it.
          if (/rejected/.test(message(err))) return { store, enabled: false };
          return { store, error: message(err) };
        }
      },
    });
    const avatarSlot = h("span", { class: "sure-mail-app__avatar", "aria-hidden": "true" });

    const top = h(
      "header",
      { class: "sure-mail-app__top" },
      h(
        "span",
        { class: "sure-mail-app__lights", "aria-hidden": "true" },
        h("span", { class: "sure-mail-app__light sure-mail-app__light--close" }),
        h("span", { class: "sure-mail-app__light sure-mail-app__light--min" }),
        h("span", { class: "sure-mail-app__light sure-mail-app__light--max" }),
      ),
      h("span", { class: "sure-mail-app__brand", text: "sure-mail" }),
      h(
        "button",
        { type: "button", class: "btn-primary sure-mail-app__new", title: "Compose (c)", onclick: () => this.openCompose() },
        icon("pencil"),
        h("span", { text: "Compose" }),
      ),
      h(
        "div",
        { class: "sure-mail-app__actions" },
        h(
          "button",
          { type: "button", class: "sure-mail-action sure-mail-app__sync", title: "Sync (r)", "aria-label": "Sync", onclick: () => void this.sync() },
          icon("refresh"),
        ),
      ),
      h(
        "div",
        { class: "sure-mail-app__search sure-mail-search" },
        h("span", { class: "sure-mail-app__search-icon", "aria-hidden": "true" }, icon("search")),
        search,
      ),
      h(
        "div",
        { class: "sure-mail-app__end" },
        h(
          "button",
          { type: "button", class: "sure-mail-action sure-mail-app__settings-btn", title: "Settings", "aria-label": "Settings", onclick: () => this.openSettings() },
          icon("settings"),
        ),
        avatarSlot,
      ),
    );

    const tabBar = createTabBar(
      SPACES.map((s) => ({ id: s.id, label: s.label, icon: s.icon, closable: s.id !== "mail" })),
      (id) => this.setSpace(id as SpaceId),
    );
    tabBar.setActive("mail");

    const railNew = h(
      "button",
      { type: "button", class: "btn-primary sure-mail-app__rail-new", title: "Compose (c)", onclick: () => this.openCompose() },
      icon("pencil"),
      h("span", { text: "Compose" }),
    );
    const railBody = h("div", { class: "sure-mail-app__rail-body" });
    const rail = h("aside", { class: "sure-mail-app__rail", "aria-label": "Folders" }, railNew, railBody);
    const listHead = h("div", { class: "sure-mail-app__list-head" });
    const listBody = h("div", { class: "sure-mail-app__list-body" });
    const list = h("section", { class: "sure-mail-app__list", "aria-label": "Messages" }, listHead, listBody);
    const readToolbar = h("div", { class: "sure-mail-app__read-toolbar" });
    const readScroll = h("div", { class: "sure-mail-app__read-scroll" });
    const reading = h("section", { class: "sure-mail-app__reading", "aria-label": "Reading pane" }, readToolbar, readScroll);
    const status = h("footer", { class: "sure-mail-app__status" });

    // The pinned Mailbox tab owns the classic three-pane grid.
    const mailbox = h("div", { class: "sure-mail-app__mailbox" }, rail, list, reading);
    const mailboxPanel = h(
      "section",
      {
        class: "sure-tabs__panel",
        role: "tabpanel",
        id: `panel-${MAILBOX_TAB_ID}`,
        "aria-labelledby": `tab-${MAILBOX_TAB_ID}`,
        dataset: { tabId: MAILBOX_TAB_ID },
      },
      mailbox,
    );
    this.panels.set(MAILBOX_TAB_ID, { el: mailboxPanel, dispose: () => {} });

    const tabStrip = h("div", {
      class: "sure-tabs__strip",
      role: "tablist",
      "aria-label": "Mail documents",
      tabindex: -1,
    });
    // A compose affordance on the document strip itself: some skins hide the
    // top Compose button, and the rail lives inside the Mailbox tab, so a
    // thread/compose document needs its own always-visible "new".
    const tabsAdd = h(
      "button",
      {
        type: "button",
        class: "sure-tabs__add sure-mail-app__tabs-add",
        title: "Compose (c)",
        "aria-label": "Compose",
        onclick: () => this.openCompose(),
      },
      icon("pencil"),
    );
    const tabsOverflow = h(
      "button",
      {
        type: "button",
        class: "sure-tabs__overflow sure-mail-app__tabs-overflow",
        title: "All open documents",
        "aria-label": "All open documents",
        "aria-haspopup": "dialog",
        onclick: () => this.openTabSheet(),
      },
      "▾",
    );
    const tabPanels = h("div", { class: "sure-tabs__panels" }, mailboxPanel);
    const tabsEl = h(
      "div",
      { class: "sure-tabs sure-mail-app__mail-tabs" },
      h("div", { class: "sure-tabs__bar" }, tabStrip, h("div", { class: "sure-tabs__actions" }, tabsAdd, tabsOverflow)),
      tabPanels,
    );
    tabStrip.addEventListener("keydown", (event) => this.onStripKeydown(event));

    const tabSheetList = h("div", { class: "sure-mail-app__tabsheet-list" });
    const tabSheet = h(
      "dialog",
      { class: "sure-dialog sure-tabs__sheet sure-mail-app__tabsheet", "aria-label": "All open documents" },
      h(
        "div",
        { class: "sure-mail-app__tabsheet-head" },
        h("strong", { text: "Open documents" }),
        h("button", { type: "button", class: "btn-secondary", onclick: () => tabSheet.close() }, "Close"),
      ),
      tabSheetList,
    );

    const mailSpace = h("div", { class: "sure-mail-app__space sure-mail-app__space--mail" }, tabsEl);
    const otherSpace = h("div", { class: "sure-mail-app__space sure-mail-app__space--other", hidden: true });

    replaceChildren(this.root, tabBar.el, top, mailSpace, otherSpace, status, settings.el, tabSheet);
    return {
      top,
      rail,
      railBody,
      list,
      listHead,
      listBody,
      readToolbar,
      readScroll,
      status,
      search,
      selection: h("span"),
      tabBar,
      settings,
      mailSpace,
      otherSpace,
      mailbox,
      tabPanels,
      tabStrip,
      tabsOverflow,
      tabSheet,
      tabSheetList,
    };
  }

  private renderFirstRun(): void {
    const prefill = this.prefill;
    const field = (label: string, key: keyof AccountInput, type = "text", value = ""): HTMLElement =>
      h(
        "label",
        { class: "sure-mail-compose__address" },
        h("span", { class: "sure-mail-compose__label", text: label }),
        h("div", { class: "sure-mail-compose__chips" },
          h("input", {
            class: "sure-mail-compose__input",
            type,
            id: `account-${key}`,
            value,
            // The first field is the account's address, not a display name: it
            // was labelled "Name" while being type=email, so typing a name got
            // the browser's "missing an @" bubble and the form never submitted.
            required: key === "address" || key === "host",
            ...(key === "address"
              ? { placeholder: "you@example.com", autocomplete: "username" }
              : {}),
            ...(key === "password" ? { autocomplete: "current-password" } : {}),
          })),
      );
    const security = h(
      "select",
      { id: "account-security", "aria-label": "IMAP security" },
      h("option", { value: "tls" }, "SSL/TLS (implicit, port 993)"),
      h("option", { value: "starttls" }, "STARTTLS (port 143)"),
    );
    security.value = prefill.socketType ?? "tls";
    const smtpSecurity = h(
      "select",
      { id: "account-smtp-security", "aria-label": "SMTP security" },
      h("option", { value: "tls" }, "SSL/TLS (implicit, port 465)"),
      h("option", { value: "starttls" }, "STARTTLS (port 587)"),
    );
    smtpSecurity.value = prefill.smtpSocketType ?? "tls";
    const status = h("span", { class: "sure-mail-compose__status" });
    const form = h(
      "form",
      {
        class: "sure-mail-compose",
        "aria-label": "Add an account",
        onsubmit: (event: Event) => {
          event.preventDefault();
          void submit();
        },
      },
      h("div", { class: "sure-mail-compose__subject" }, h("strong", { text: "Add an account" })),
      // A static deploy has a store but no mail host. Saying so here, rather
      // than only in the status bar, is the difference between "broken" and
      // "not connected yet".
      ...(this.host.net.connected
        ? []
        : [
            h("p", {
              class: "sure-mail-compose__hint",
              text:
                "No mail host is attached to this page. You can add an account and keep it locally, " +
                "but fetching mail needs the local relay running on this machine.",
            }),
          ]),
      field("Email address", "address", "email", prefill.address ?? ""),
      field("IMAP host", "host", "text", prefill.host ?? ""),
      field("Port", "port", "number", String(prefill.port ?? 993)),
      field("User", "user", "text", prefill.user ?? ""),
      field("Password", "password", "password", prefill.password ?? ""),
      field("SMTP host", "smtpHost", "text", prefill.smtpHost ?? ""),
      field("SMTP port", "smtpPort", "number", String(prefill.smtpPort ?? 465)),
      h("label", { class: "sure-mail-compose__address" },
        h("span", { class: "sure-mail-compose__label", text: "SMTP security" }),
        smtpSecurity),
      h("label", { class: "sure-mail-compose__address" },
        h("span", { class: "sure-mail-compose__label", text: "IMAP security" }),
        security),
      h("footer", { class: "sure-mail-compose__footer" }, status,
        h("div", { class: "sure-mail-compose__actions" },
          h("button", { type: "submit", class: "btn-primary" }, "Add account"))),
    );

    const read = (key: string): string => {
      const el = document.getElementById(`account-${key}`);
      return el instanceof HTMLInputElement ? el.value.trim() : "";
    };
    const submit = async (): Promise<void> => {
      status.textContent = "Adding…";
      try {
        const smtpHost = read("smtpHost");
        const smtpPort = Number(read("smtpPort")) || 0;
        await this.addAccount({
          address: read("address"),
          host: read("host"),
          port: Number(read("port")) || 993,
          socketType: security.value === "starttls" ? "starttls" : "tls",
          smtpSocketType: smtpSecurity.value === "starttls" ? "starttls" : "tls",
          user: read("user"),
          password: read("password"),
          ...(smtpHost ? { smtpHost } : {}),
          ...(smtpPort ? { smtpPort } : {}),
        });
        status.textContent = "Account added.";
      } catch (err) {
        status.textContent = message(err);
      }
    };

    replaceChildren(this.els.railBody, h("div", { class: "sure-mail-app__empty", text: "No account yet." }));
    replaceChildren(this.els.listBody, h("div", { class: "sure-mail-app__empty", text: "" }));
    replaceChildren(this.els.readScroll, h("div", { class: "sure-mail-app__firstrun" }, form));
  }

  private renderFolderTree(): void {
    if (!this.account) {
      replaceChildren(this.els.railBody, h("div", { class: "sure-mail-app__empty", text: "No account." }));
      return;
    }
    // Every account is visible and switchable, not just the active one.
    const accounts = h(
      "ul",
      { class: "sure-mail-tree sure-mail-app__accounts", role: "list", "aria-label": "Accounts" },
      ...this.accountRows.map((a) =>
        h(
          "li",
          {},
          h(
            "button",
            {
              type: "button",
              class: `sure-mail-tree__item${a.id === this.account?.id ? " is-selected" : ""}`,
              title: `${a.address} · ${a.host}`,
              onclick: () => void this.activateAccount(a),
            },
            h("span", { class: "sure-mail-tree__label", text: a.address }),
          ),
        ),
      ),
    );
    const tree = h("div");
    renderFolderTree(tree, this.folders, this.mode === "search" ? null : this.selectedFolder, {
      onSelect: (path) => void this.openFolder(path),
    }, { labels: [this.account.address, "Local Folders"] });
    replaceChildren(this.els.railBody, accounts, tree);
  }

  private renderListHead(): void {
    const tabs = h(
      "div",
      { class: "sure-mail-app__list-tabs", role: "tablist", "aria-label": "Focus" },
      h("button", { type: "button", class: "sure-mail-search__chip is-active", "aria-pressed": "true" }, "Focused"),
      h("button", { type: "button", class: "sure-mail-search__chip", "aria-pressed": "false" }, "Other"),
    );
    const sort = h("span", { class: "sure-mail-app__sort", text: this.mode === "drafts" ? "Sort: Updated" : "Sort: Date" });
    const columns = h(
      "button",
      {
        type: "button",
        class: "sure-mail-app__columns",
        "aria-pressed": this.columns.enabled ? "true" : "false",
        title: "Adjustable columns — drag the dividers; remembered for this browser",
        onclick: () => {
          this.columns = { ...this.columns, enabled: !this.columns.enabled };
          saveColumns(this.columns);
          this.renderListHead();
          this.renderMessageList();
        },
      },
      "Columns",
    );
    this.els.selection.textContent = this.selectionLabel();
    this.els.selection.className = "sure-mail-app__selection";
    replaceChildren(this.els.listHead, tabs, sort, columns, this.els.selection);
  }

  private selectionLabel(): string {
    const count = this.selectedIds.size;
    const shown = this.mode === "drafts" ? this.drafts.length : this.messages.length;
    if (count > 0) return `${count} selected · ${shown} shown`;
    return `${shown} shown`;
  }

  private renderReadToolbar(): void {
    replaceChildren(
      this.els.readToolbar,
      actionBar("Message actions", [
        { icon: "reply", title: "Reply", onClick: () => this.openReply("reply") },
        { icon: "replyAll", title: "Reply to all", onClick: () => this.openReply("replyAll") },
        { icon: "forward", title: "Forward", onClick: () => this.openReply("forward") },
      ]),
    );
  }

  private renderMessageList(): void {
    if (this.space !== "mail") return;
    if (this.mode === "drafts") {
      this.renderDraftList();
      this.renderListHead();
      return;
    }
    const handlers = {
      onSelect: (index: number): void => void this.openMessage(index),
      onOpen: (index: number): void => this.openThreadAt(index),
    };
    const options = {
      stacked: this.skin.stackedList,
      selectable: true,
      selectedIds: this.selectedIds,
      onToggleSelect: (id: string, checked: boolean): void => this.toggleSelect(id, checked),
      actions: (message: MessageRow): { icon: "reply" | "forward"; title: string; onClick: () => void }[] => [
        { icon: "reply", title: "Reply", onClick: () => this.openReply("reply", message) },
        { icon: "forward", title: "Forward", onClick: () => this.openReply("forward", message) },
      ],
      columns: this.columns,
      onColumns: (next: ColumnState): void => {
        this.columns = next;
        saveColumns(next);
        this.renderMessageList();
      },
    };
    if (this.mode === "search") {
      renderMessageList(this.els.listBody, this.messages, this.activeMessage?.id ?? null, handlers, {
        ...options,
        showFolder: true,
        empty: `No messages match “${this.searchQuery}”.`,
      });
    } else {
      renderMessageList(this.els.listBody, this.messages, this.activeMessage?.id ?? null, handlers, {
        ...options,
        empty: "No messages in this folder yet — press Sync (r) to fetch.",
      });
    }
    this.renderListHead();
  }

  private renderDraftList(): void {
    if (this.drafts.length === 0) {
      replaceChildren(
        this.els.listBody,
        h("div", { class: "sure-mail-app__empty", text: "No drafts yet — compose a message and save it." }),
      );
      return;
    }
    const list = h("div", { class: "sure-mail-app__draft-list", role: "list", "aria-label": "Drafts" });
    for (const draft of this.drafts) {
      list.append(
        h(
          "button",
          {
            type: "button",
            class: "sure-mail-app__draft-row",
            role: "listitem",
            title: draft.subject || "(no subject)",
            onclick: () => void this.openDraftTab(draft.id),
          },
          h("span", { class: "sure-mail-app__draft-subject", text: draft.subject || "(no subject)" }),
          h("span", {
            class: "sure-mail-app__draft-meta",
            text: `${formatAddresses(draft.toaddrs) || "No recipient"} · ${formatDate(draft.updatedAt)}`,
          }),
        ),
      );
    }
    replaceChildren(this.els.listBody, list);
  }

  private renderReading(): void {
    this.els.readToolbar.querySelectorAll("button").forEach((button) => {
      button.disabled = this.body === null;
    });
    renderReading(this.els.readScroll, this.body);
  }

  private renderStatus(text?: string): void {
    const parts: string[] = [];
    if (text) parts.push(text);
    if (this.account) parts.push(this.account.address);
    parts.push(this.host.net.connected ? "relay online" : "relay offline — local store only");
    const progress = this.syncProgress;
    if (this.syncOp >= 0 && progress) {
      parts.push(
        progress.phase === "listing"
          ? "listing folders…"
          : `${progress.done}/${progress.total} · ${progress.folder}`,
      );
    } else if (this.busy) {
      parts.push("working…");
    }
    const line = h("span", { class: "sure-mail-app__keyhint", text: parts.join("  ·  ") });
    replaceChildren(
      this.els.status,
      line,
      this.syncOp >= 0
        ? h(
            "button",
            {
              type: "button",
              class: "sure-mail-app__status-action",
              title: "Stop this sync (the connection is closed; what has been stored stays)",
              onclick: () => this.cancelSync(),
            },
            "Cancel sync",
          )
        : null,
    );
  }

  private setBusy(busy: boolean, note?: string): void {
    this.busy = busy;
    this.renderStatus(note);
  }

  // -- inner Mail tabs ------------------------------------------------------

  private ensureMailboxTab(): void {
    if (this.tabs.get(MAILBOX_TAB_ID)) return;
    this.tabs.open(
      {
        id: MAILBOX_TAB_ID,
        kind: "mailbox",
        title: "Mailbox",
        pinned: true,
        closable: false,
        dedupeKey: MAILBOX_DEDUPE_KEY,
        meta: this.account ? { accountId: this.account.id } : {},
      },
      { activate: false },
    );
  }

  /** Render the strip, panel visibility and the mobile sheet from one snapshot. */
  private renderTabs(): void {
    const snapshot = this.tabs.snapshot();
    const strip = this.els.tabStrip;
    const hadFocus = strip.contains(document.activeElement);
    const focusedId = document.activeElement instanceof HTMLElement
      ? document.activeElement.closest<HTMLElement>(".sure-tab")?.dataset.tabId ?? null
      : null;

    const items: HTMLElement[] = [];
    for (const tab of snapshot.tabs) {
      const selected = tab.id === snapshot.activeId;
      const close = tab.closable
        ? h(
            "button",
            {
              type: "button",
              class: "sure-tab__close",
              title: `Close ${tab.title}`,
              "aria-label": `Close ${tab.title}`,
              onclick: (event: Event) => {
                event.stopPropagation();
                void this.requestClose(tab.id);
              },
            },
            "✕",
          )
        : null;
      items.push(
        h(
          "div",
          {
            class: "sure-tab",
            role: "tab",
            id: `tab-${tab.id}`,
            "aria-controls": `panel-${tab.id}`,
            "aria-selected": selected ? "true" : "false",
            "data-tab-id": tab.id,
            "data-pinned": tab.pinned ? "true" : "false",
            "data-closable": tab.closable ? "true" : "false",
            title: tab.title,
            tabindex: selected ? 0 : -1,
            onclick: () => this.tabs.activate(tab.id),
            onkeydown: (event: KeyboardEvent) => {
              if (event.key === "Enter" || event.key === " ") {
                event.preventDefault();
                this.tabs.activate(tab.id);
              } else if (event.key === "Delete" && tab.closable) {
                event.preventDefault();
                void this.requestClose(tab.id);
              }
            },
          },
          h("span", { class: "sure-tab__title", text: tab.title }),
          h("span", {
            class: "sure-tab__dirty",
            "aria-label": "Unsaved changes",
            hidden: !tab.dirty,
          }),
          close,
        ),
      );
    }
    replaceChildren(strip, ...items);
    if (hadFocus) {
      const target =
        (focusedId && strip.querySelector<HTMLElement>(`.sure-tab[data-tab-id="${cssEscape(focusedId)}"]`)) ||
        strip.querySelector<HTMLElement>('.sure-tab[aria-selected="true"]');
      target?.focus({ preventScroll: true });
    }

    for (const [id, panel] of this.panels) {
      panel.el.hidden = id !== snapshot.activeId;
      panel.el.setAttribute("aria-hidden", id === snapshot.activeId ? "false" : "true");
    }
    this.root.dataset.tabCount = String(snapshot.tabs.length);
    this.root.dataset.dirty = snapshot.hasDirty ? "true" : "false";
    if (this.els.tabSheet.open) this.renderTabSheet();
  }

  private onStripKeydown(event: KeyboardEvent): void {
    // Only the navigation keys belong to the tablist roving focus; Enter/Space
    // and Delete are handled by the focused tab itself, so they never run
    // twice (a dirty tab must open exactly one close prompt).
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    const item = event.target instanceof HTMLElement ? event.target.closest<HTMLElement>(".sure-tab") : null;
    if (!item) return;
    const items = Array.from(this.els.tabStrip.querySelectorAll<HTMLElement>(".sure-tab"));
    const index = items.indexOf(item);
    if (index < 0) return;
    const action = tablistKeyAction(event.key, index, items.length);
    if (!action) return;
    event.preventDefault();
    if (action.type === "close") {
      const id = item.dataset.tabId;
      if (id) void this.requestClose(id);
      return;
    }
    items[action.index]?.focus();
  }

  private openTabSheet(): void {
    if (!this.els.tabSheet.open) {
      this.renderTabSheet();
      this.els.tabSheet.showModal();
    }
  }

  private renderTabSheet(): void {
    const snapshot = this.tabs.snapshot();
    const rows = snapshot.tabs.map((tab) =>
      h(
        "div",
        { class: "sure-mail-app__tabsheet-item", role: "listitem", "aria-current": tab.id === snapshot.activeId ? "true" : "false" },
        h(
          "button",
          {
            type: "button",
            class: "sure-mail-app__tabsheet-open",
            title: tab.title,
            onclick: () => {
              this.tabs.activate(tab.id);
              this.els.tabSheet.close();
            },
          },
          h("span", { class: "sure-mail-app__tabsheet-title", text: tab.title }),
          tab.dirty ? h("span", { class: "sure-mail-app__tabsheet-dirty", "aria-label": "Unsaved changes" }) : null,
        ),
        tab.closable
          ? h(
              "button",
              {
                type: "button",
                class: "sure-tab__close",
                title: `Close ${tab.title}`,
                "aria-label": `Close ${tab.title}`,
                onclick: () => {
                  this.els.tabSheet.close();
                  void this.requestClose(tab.id);
                },
              },
              "✕",
            )
          : null,
      ),
    );
    replaceChildren(
      this.els.tabSheetList,
      ...(rows.length > 0 ? rows : [h("div", { class: "sure-mail-app__empty", text: "No open documents." })]),
    );
  }

  private attachComposeTab(tabId: string, prefill: Partial<ComposeFields>): ComposeTab {
    const compose = createComposeTab(
      {
        onSave: (fields) => this.saveComposeFields(tabId, fields),
        onSend: (fields) => this.sendComposeFields(tabId, fields),
        onClose: () => void this.requestClose(tabId),
        onDirty: () => {
          const tab = this.tabs.get(tabId);
          this.tabs.update(tabId, {
            dirty: true,
            title: compose.read().subject.trim() || "New message",
            meta: tab?.meta,
          });
        },
      },
      { idPrefix: `compose-${++this.composeSeq}` },
    );
    compose.setFields(prefill);
    const panel = h(
      "section",
      {
        class: "sure-tabs__panel sure-mail-app__composepanel",
        role: "tabpanel",
        id: `panel-${tabId}`,
        "aria-labelledby": `tab-${tabId}`,
        dataset: { tabId },
      },
      compose.el,
    );
    this.panels.set(tabId, { el: panel, dispose: () => compose.dispose() });
    this.composeTabs.set(tabId, compose);
    this.els.tabPanels.append(panel);
    this.tabs.activate(tabId);
    compose.focus();
    return compose;
  }

  private async saveComposeFields(tabId: string, fields: ComposeFields): Promise<string> {
    const tab = this.tabs.get(tabId);
    const compose = this.composeTabs.get(tabId);
    if (!tab || !compose || !this.account) throw new Error("This compose tab is no longer open.");
    const meta = tab.meta ?? {};
    try {
      const id = await saveDraft(this.host, {
        ...(meta.draftId ? { id: meta.draftId } : {}),
        account: Number(this.account.id),
        mode: meta.mode ?? "new",
        subject: fields.subject,
        fromaddr: this.account.address,
        toaddrs: JSON.stringify(addresses(fields.to)),
        ccaddrs: JSON.stringify(addresses(fields.cc)),
        body_text: fields.body,
        in_reply_to: meta.inReplyTo ?? "",
        references_hdr: meta.references ?? "",
        now: Date.now(),
      });
      this.tabs.update(tabId, {
        title: fields.subject.trim() || "New message",
        dirty: false,
        meta: { ...meta, accountId: this.account.id, draftId: id },
      });
      compose.setStatus("Draft saved");
      if (this.mode === "drafts") await this.refreshDrafts();
      return "Draft saved";
    } catch (err) {
      const detail = `Save failed: ${message(err)}`;
      compose.setStatus(detail);
      throw new Error(detail);
    }
  }

  private async sendComposeFields(tabId: string, fields: ComposeFields): Promise<string> {
    if (!this.account) throw new Error("Add an account before sending.");
    const to = addresses(fields.to);
    if (to.length === 0) throw new Error("Add at least one recipient.");
    const cc = addresses(fields.cc);
    const tab = this.tabs.get(tabId);
    const meta = tab?.meta ?? {};
    const outbound: Record<string, unknown> = {
      from: { address: this.account.address },
      to,
      cc,
      subject: fields.subject,
      text: fields.body,
    };
    if (meta.inReplyTo) outbound.inReplyTo = meta.inReplyTo;
    if (meta.references) outbound.references = meta.references;
    // One shared flow with the CLI (D15): send, file the copy to Sent, audit
    // the send. The flow is best-effort on the Sent append, so a filed copy is
    // reported but never required for the send to succeed.
    const outcome = await sendComposed(
      (kind, args, timeoutMs) => runOp(this.host, kind, args, timeoutMs ?? 120000),
      { id: Number(this.account.id), address: this.account.address },
      outbound,
    );
    if (meta.draftId) {
      try {
        await markDraftSent(this.host, Number(this.account.id), meta.draftId, Date.now(), outcome.messageId);
      } catch {
        // The message is already sent; a stale draft row is not worth failing.
      }
    }
    const status = outcome.appended
      ? `Sent — ${outcome.messageId}`
      : `Sent — ${outcome.messageId} (not filed to Sent: ${outcome.appendNote})`;
    this.renderStatus(status);
    if (this.mode === "drafts") await this.refreshDrafts();
    // A successful send closes the document; force skips the dirty prompt.
    void this.requestClose(tabId, { force: true });
    return status;
  }

  private async refreshDrafts(): Promise<void> {
    if (!this.account || this.mode !== "drafts") return;
    this.drafts = (await listDrafts(this.host, Number(this.account.id), 100, "draft")).map(toDraft);
    this.renderMessageList();
  }

  /** The tab store's async close veto: only a dirty compose tab asks. */
  private async confirmTabClose(tab: MailTabRecord): Promise<boolean> {
    if (tab.kind !== "compose" || !tab.dirty) return true;
    const compose = this.composeTabs.get(tab.id);
    if (!compose) return true;
    return this.askDirtyClose(tab, compose);
  }

  /** Three-way dirty-close dialog: Save draft / Discard / Cancel. */
  private askDirtyClose(tab: MailTabRecord, compose: ComposeTab): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const dialog = h(
        "dialog",
        { class: "sure-dialog sure-mail-app__dirty", "aria-label": "Unsaved changes" },
        h("h2", { class: "sure-mail-app__dirty-title", text: "Save this draft before closing?" }),
        h("p", { class: "sure-mail-app__dirty-note", text: "Your edits will be lost if you discard them." }),
        h(
          "div",
          { class: "sure-mail-app__dirty-actions" },
          h("button", { type: "button", class: "btn-primary", onclick: () => void onSave() }, "Save draft"),
          h("button", { type: "button", class: "btn-danger", onclick: () => void onDiscard() }, "Discard"),
          h("button", { type: "button", class: "btn-secondary", onclick: () => finish(false) }, "Cancel"),
        ),
      );
      const finish = (value: boolean): void => {
        if (settled) return;
        settled = true;
        if (dialog.open) dialog.close();
        dialog.remove();
        resolve(value);
      };
      const onSave = async (): Promise<void> => {
        try {
          await this.saveComposeFields(tab.id, compose.read());
          finish(true);
        } catch {
          // The compose status already shows the failure; keep the tab open.
          finish(false);
        }
      };
      const onDiscard = async (): Promise<void> => {
        const draftId = tab.meta?.draftId;
        if (draftId && this.account) {
          try {
            await deleteDraft(this.host, Number(this.account.id), draftId);
          } catch {
            // A failed discard must not trap the tab: close it and let the
            // next Drafts view show the truth.
          }
        }
        if (this.mode === "drafts") await this.refreshDrafts();
        finish(true);
      };
      // Escape in a dialog fires `cancel`; it means Cancel, never Discard.
      dialog.addEventListener("cancel", (event) => {
        event.preventDefault();
        finish(false);
      });
      document.body.append(dialog);
      dialog.showModal();
    });
  }

  private async requestClose(id: string, options: { force?: boolean } = {}): Promise<void> {
    const result = await closeMailTab(
      this.tabs,
      id,
      {
        // Captured synchronously, before the async veto can yield: a closed tab
        // never leaves its panel/listeners behind looking at a stale record.
        capture: () => ({ panel: this.panels.get(id), compose: this.composeTabs.get(id) }),
        dispose: ({ panel, compose }) => {
          compose?.dispose();
          panel?.dispose();
          panel?.el.remove();
          this.panels.delete(id);
          this.composeTabs.delete(id);
          this.threadData.delete(id);
        },
      },
      options,
    );
    if (result.ok) {
      this.renderTabs();
      if (this.tabs.snapshot().tabs.length === 0) {
        this.ensureMailboxTab();
        this.tabs.activate(MAILBOX_TAB_ID);
        this.renderTabs();
      }
    }
  }

  private openThreadTab(message: MessageRow): void {
    if (!this.account) return;
    const threadId = message.threadId;
    if (!threadId) {
      void this.openMessage(this.selectedIndex);
      return;
    }
    const dedupeKey = `thread:${threadId}`;
    const existing = this.tabs.findByDedupeKey(dedupeKey);
    if (existing) {
      this.tabs.activate(existing.id);
      return;
    }
    const opened = this.tabs.open({
      kind: "thread",
      dedupeKey,
      title: message.subject || "Thread",
      meta: { accountId: this.account.id, threadId },
    });
    if (!opened.ok) {
      this.renderStatus(`Cannot open more than ${opened.maxTabs} tabs.`);
      return;
    }
    this.createThreadPanel(opened.tab.id);
    this.renderTabs();
    void this.populateThreadPanel(opened.tab.id, threadId).then((ok) => {
      if (!ok) void this.requestClose(opened.tab.id, { force: true });
    });
  }

  private createThreadPanel(tabId: string): void {
    const scroll = h("div", { class: "sure-mail-app__thread-scroll" }, h("div", { class: "sure-mail-app__empty", text: "Loading conversation…" }));
    const toolbar = actionBar("Thread actions", [
      { icon: "reply", title: "Reply", onClick: () => this.replyToThread(tabId, "reply") },
      { icon: "replyAll", title: "Reply to all", onClick: () => this.replyToThread(tabId, "replyAll") },
      { icon: "forward", title: "Forward", onClick: () => this.replyToThread(tabId, "forward") },
    ]);
    const panel = h(
      "section",
      {
        class: "sure-tabs__panel sure-mail-app__threadpanel",
        role: "tabpanel",
        id: `panel-${tabId}`,
        "aria-labelledby": `tab-${tabId}`,
        dataset: { tabId },
      },
      h("div", { class: "sure-mail-app__thread-toolbar" }, toolbar),
      scroll,
    );
    this.panels.set(tabId, { el: panel, dispose: () => {} });
    this.els.tabPanels.append(panel);
    void scroll;
  }

  /** Load a thread and render it. False means the conversation is gone. */
  private async populateThreadPanel(tabId: string, threadId: string): Promise<boolean> {
    const panel = this.panels.get(tabId);
    if (!panel || !this.account) return false;
    const data = await loadThread(this.host, Number(this.account.id), threadId);
    if (!data) {
      replaceChildren(panel.el, h("div", { class: "sure-mail-app__empty", text: "This conversation no longer exists." }));
      this.renderStatus("That conversation no longer exists.");
      return false;
    }
    this.threadData.set(tabId, data);
    const tab = this.tabs.get(tabId);
    this.tabs.update(tabId, {
      title: data.thread.subject || "Thread",
      dirty: false,
      meta: { ...tab?.meta, accountId: this.account.id, threadId },
    });
    const scroll = panel.el.querySelector(".sure-mail-app__thread-scroll");
    const container = scroll instanceof HTMLElement ? scroll : panel.el;
    const list = h("div", { class: "sure-mail-app__thread-list" });
    for (const item of data.messages) {
      list.append(threadMessageCard(item));
    }
    replaceChildren(container, list);
    this.renderTabs();
    return true;
  }

  private replyToThread(tabId: string, kind: "reply" | "replyAll" | "forward"): void {
    const data = this.threadData.get(tabId);
    const message = data?.messages[data.messages.length - 1];
    if (!message) return;
    const mode = kind;
    if (kind === "forward") {
      this.openCompose({ subject: `Fwd: ${message.subject}`, body: "" }, { mode });
      return;
    }
    this.openCompose(
      {
        to: kind === "replyAll" ? [message.from, message.to].filter(Boolean).join(", ") : message.from,
        subject: /^re:/i.test(message.subject) ? message.subject : `Re: ${message.subject}`,
        body: "",
      },
      { mode, inReplyTo: message.messageId, references: message.messageId },
    );
  }

  private async restoreTabs(): Promise<void> {
    if (this.sessionRestored || !this.account) return;
    this.sessionRestored = true;
    const accountId = this.account.id;
    const snapshot = this.tabs.snapshot();
    for (const tab of snapshot.tabs) {
      if (tab.kind === "mailbox") {
        this.tabs.update(tab.id, { meta: { ...tab.meta, accountId } });
        continue;
      }
      if (tab.kind === "thread") {
        const threadId = tab.meta?.threadId;
        if (!threadId) {
          await this.requestClose(tab.id, { force: true });
          continue;
        }
        try {
          this.createThreadPanel(tab.id);
          const ok = await this.populateThreadPanel(tab.id, threadId);
          if (!ok) await this.requestClose(tab.id, { force: true });
        } catch {
          // A corrupt/missing store row must not stop the app from booting.
          await this.requestClose(tab.id, { force: true });
        }
        continue;
      }
      if (tab.kind === "compose") {
        const draftId = tab.meta?.draftId;
        if (!draftId) {
          await this.requestClose(tab.id, { force: true });
          continue;
        }
        try {
          const row = await loadDraft(this.host, Number(accountId), draftId);
          if (!row) {
            await this.requestClose(tab.id, { force: true });
            continue;
          }
          const draft = toDraft(row);
          this.attachComposeTab(tab.id, {
            to: formatAddresses(draft.toaddrs),
            cc: formatAddresses(draft.ccaddrs),
            subject: draft.subject,
            body: draft.bodyText,
          });
          // Content came from the store: the restored tab is clean until edited.
          this.tabs.update(tab.id, {
            title: draft.subject.trim() || "Draft",
            dirty: false,
            meta: {
              accountId,
              draftId: draft.id,
              mode: draft.mode,
              inReplyTo: draft.inReplyTo,
              references: draft.references,
            },
          });
        } catch {
          await this.requestClose(tab.id, { force: true });
        }
      }
    }
    const remaining = this.tabs.snapshot();
    const wanted =
      remaining.activeId && remaining.tabs.some((tab) => tab.id === remaining.activeId)
        ? remaining.activeId
        : remaining.tabs[0]?.id ?? null;
    if (wanted) this.tabs.activate(wanted);
    this.renderTabs();
  }

  // -- keyboard -------------------------------------------------------------

  private installKeyboard(): void {
    const onKey = (event: KeyboardEvent): void => {
      const target = event.target;
      const typing =
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        target instanceof HTMLSelectElement ||
        (target instanceof HTMLElement && target.isContentEditable);
      const inDialog = target instanceof Element && target.closest("dialog[open]") !== null;
      if (event.key === "Escape") {
        if (this.els.tabSheet.open) {
          this.els.tabSheet.close();
          event.preventDefault();
          return;
        }
        if (this.els.settings.isOpen()) {
          this.els.settings.close();
          event.preventDefault();
          return;
        }
        if (inDialog) return; // the dialog's own cancel handler decides
        const active = this.tabs.snapshot().activeId;
        const tab = active ? this.tabs.get(active) : undefined;
        if (tab && tab.kind !== "mailbox" && !typing) {
          void this.requestClose(tab.id);
          event.preventDefault();
        }
        return;
      }
      if (!typing && !inDialog) {
        const shortcut = mailTabsShortcut(event);
        if (shortcut) {
          switch (shortcut.type) {
            case "close": {
              const active = activeTabId(this.tabs);
              if (active) void this.requestClose(active);
              break;
            }
            case "next":
              this.tabs.activateNext();
              break;
            case "prev":
              this.tabs.activatePrev();
              break;
            case "activate":
              this.tabs.activateByIndex(shortcut.index);
              break;
          }
          event.preventDefault();
          return;
        }
      }
      if (typing) {
        if (event.key === "Enter" && target === this.els.search) {
          void this.runSearch(this.els.search.value);
          event.preventDefault();
        }
        return;
      }
      switch (event.key) {
        case "/":
          this.els.search.focus();
          event.preventDefault();
          break;
        case "c":
          this.openCompose();
          event.preventDefault();
          break;
        case ",":
          this.openSettings();
          event.preventDefault();
          break;
        case "j":
        case "ArrowDown":
          this.moveSelection(1);
          event.preventDefault();
          break;
        case "k":
        case "ArrowUp":
          this.moveSelection(-1);
          event.preventDefault();
          break;
        case "Enter":
        case "o":
          if (this.selectedIndex >= 0) void this.openMessage(this.selectedIndex);
          event.preventDefault();
          break;
        case "r":
          void this.sync();
          event.preventDefault();
          break;
        default:
          break;
      }
    };
    document.addEventListener("keydown", onKey);
    this.els.search.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        void this.runSearch(this.els.search.value);
        event.preventDefault();
      } else if (event.key === "Escape") {
        this.els.search.value = "";
        void this.runSearch("");
      }
    });
  }

  private moveSelection(delta: number): void {
    if (this.messages.length === 0) return;
    const next = Math.min(this.messages.length - 1, Math.max(0, this.selectedIndex + delta));
    if (next !== this.selectedIndex) void this.openMessage(next);
  }

  private applySkin(id: string): void {
    this.skin = getSkin(id);
    applySkin(document, this.skin);
    this.root.dataset.skin = this.skin.id;
    // A new skin means a new grid template: re-apply any pinned pane widths.
    this.panes?.apply();
    this.els.settings.setSkin(this.skin.id);
    try {
      localStorage.setItem("sure-mail.skin", this.skin.id);
    } catch {
      // localStorage may be unavailable (private mode); the skin still applies.
    }
    this.renderMessageList();
  }

  private applyTheme(theme: ThemeChoice): void {
    this.els.settings.setTheme(theme);
    this.setResolvedTheme(resolveTheme(theme));
    try {
      localStorage.setItem("sure-mail.theme", theme);
    } catch {
      // localStorage may be unavailable (private mode); the theme still applies.
    }
  }

  private setResolvedTheme(resolved: "light" | "dark"): void {
    document.documentElement.dataset.theme = resolved;
  }

  private installThemeWatcher(): void {
    const media = window.matchMedia?.("(prefers-color-scheme: dark)");
    media?.addEventListener?.("change", () => {
      if (this.theme === "auto") this.setResolvedTheme(resolveTheme("auto"));
    });
  }
}

function activeTabId(tabs: MailTabStore): string | null {
  return tabs.snapshot().activeId;
}

function threadMessageCard(item: ThreadMessage): HTMLElement {
  return h(
    "article",
    { class: "sure-mail-app__thread-message" },
    h(
      "div",
      { class: "sure-mail-app__thread-message-head" },
      h("span", { class: "sure-mail-app__thread-from", text: item.from || "(unknown sender)" }),
      h("span", { class: "sure-mail-app__thread-date", text: formatFullDate(item.internaldate) }),
    ),
    h("h3", { class: "sure-mail-thread__title", text: item.subject || "(no subject)" }),
    h(
      "div",
      { class: "sure-mail-thread__body" },
      h("div", { class: "sure-mail-app__body-text", text: item.bodyText || "(no text body)" }),
    ),
  );
}

function isDraftsFolder(folder: FolderRow | undefined): boolean {
  if (!folder) return false;
  const name = folder.name.toLowerCase().replace(/[^a-z]/g, "");
  if (name === "draft" || name === "drafts") return true;
  return /\bdrafts?\b/i.test(folder.flags);
}

function resolveTheme(theme: ThemeChoice): "light" | "dark" {
  if (theme === "light" || theme === "dark") return theme;
  return window.matchMedia?.("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

function addresses(value: string): { address: string }[] {
  return value
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
    .map((address) => ({ address }));
}

function cssEscape(value: string): string {
  return typeof CSS !== "undefined" && typeof CSS.escape === "function"
    ? CSS.escape(value)
    : value.replace(/[^a-zA-Z0-9_-]/g, (ch) => `\\${ch}`);
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
