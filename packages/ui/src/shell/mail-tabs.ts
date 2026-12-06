// Mail document tabs: the zero-DOM contract around sure-ui's headless tab
// store. It adds only what the mail shell needs — tab kinds, privacy-safe
// persistence, the dirty-draft veto and a close helper that captures a panel
// handle BEFORE awaiting the async veto, so a closed tab can never leak its
// DOM or listeners (the sure-agent-term v0.4.1 lesson).
//
// The controller is deliberately product-agnostic about DOM and React-style
// state: app.ts owns panels, rendering and the compose fields. This module
// owns ordering, dedupe, persistence rules and close ordering, so it can be
// unit-tested without a browser.
import {
  createTabStore,
  type CloseTabResult,
  type SerializedTabEntry,
  type SerializedTabState,
  type TabPersistence,
  type TabRecord,
  type TabStore,
  type TabStoreOptions,
} from "@shing.wong/sure-ui/tabs";

export type MailTabKind = "mailbox" | "thread" | "compose";

/**
 * Per-tab state that is safe to persist. It deliberately has no subject or
 * body: the durable draft lives in the store, and tab state must never leak
 * private mail into browser storage.
 */
export interface MailTabMeta {
  accountId?: string;
  threadId?: string;
  /** `null` means a compose tab that has not been saved yet (not persisted). */
  draftId?: string | null;
  mode?: "new" | "reply" | "replyAll" | "forward";
  inReplyTo?: string;
  references?: string;
}

export type MailTabRecord = TabRecord<MailTabMeta>;
export type MailTabStore = TabStore<MailTabMeta>;

export const MAILBOX_TAB_ID = "mailbox";
export const MAILBOX_DEDUPE_KEY = "mailbox";
export const TABS_STORAGE_KEY = "sure-mail.tabs.v1";

/** A tab title that reveals nothing when it is written to storage. */
export function neutralTabTitle(kind: string): string {
  switch (kind) {
    case "thread":
      return "Thread";
    case "compose":
      return "Draft";
    default:
      return "Mailbox";
  }
}

/**
 * Persist only durable tabs: the pinned Mailbox, real threads, and compose
 * tabs that already have a stored draft id. Unsaved drafts stay in memory.
 */
export function shouldPersist(tab: TabRecord<MailTabMeta>): boolean {
  if (tab.kind === "mailbox") return true;
  const account = tab.meta?.accountId;
  if (typeof account !== "string" || account.length === 0) return false;
  if (tab.kind === "thread") return typeof tab.meta?.threadId === "string" && tab.meta.threadId.length > 0;
  if (tab.kind === "compose") return typeof tab.meta?.draftId === "string" && tab.meta.draftId.length > 0;
  return false;
}

/** Keep only the ids a restored tab needs; drop anything the app did not define. */
export function sanitizeMeta(meta: unknown): MailTabMeta | undefined {
  if (!meta || typeof meta !== "object") return undefined;
  const raw = meta as Record<string, unknown>;
  const out: MailTabMeta = {};
  for (const key of ["accountId", "threadId", "draftId", "mode", "inReplyTo", "references"] as const) {
    const value = raw[key];
    if (typeof value === "string") {
      if (value.length > 0) (out as Record<string, unknown>)[key] = value;
    } else if (key === "draftId" && value === null) {
      out.draftId = null;
    }
  }
  if (out.mode !== undefined && !["new", "reply", "replyAll", "forward"].includes(out.mode)) {
    delete out.mode;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** The slice of Web Storage the tab persistence needs. */
export interface TabStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
}

/** sessionStorage when it exists; `null` in Node or a locked-down context. */
export function defaultTabStorage(): TabStorage | null {
  try {
    return typeof sessionStorage === "undefined" ? null : sessionStorage;
  } catch {
    return null;
  }
}

/**
 * Normalize a persisted state: neutral titles, `dirty: false`, dropped junk.
 * A saved draft's content is re-read from the store after restore, so a
 * restored tab is never dirty until the user edits it again.
 */
export function normalizeSerializedState(state: unknown): SerializedTabState<MailTabMeta> | null {
  if (!state || typeof state !== "object") return null;
  const raw = state as Record<string, unknown>;
  if (raw.version !== 1 || !Array.isArray(raw.tabs)) return null;
  const tabs: SerializedTabEntry<MailTabMeta>[] = [];
  const seen = new Set<string>();
  for (const entry of raw.tabs) {
    if (!entry || typeof entry !== "object") continue;
    const item = entry as Record<string, unknown>;
    const id = item.id;
    const kind = item.kind;
    if (typeof id !== "string" || id.length === 0 || seen.has(id)) continue;
    if (kind !== "mailbox" && kind !== "thread" && kind !== "compose") continue;
    const meta = sanitizeMeta(item.meta);
    if (kind === "thread" && meta?.threadId === undefined) continue;
    if (kind === "compose" && (meta?.draftId === undefined || meta.draftId === null)) continue;
    seen.add(id);
    tabs.push({
      id,
      kind,
      title: neutralTabTitle(kind),
      pinned: kind === "mailbox",
      closable: kind !== "mailbox",
      dirty: false,
      ...(typeof item.dedupeKey === "string" ? { dedupeKey: item.dedupeKey } : {}),
      ...(meta === undefined ? {} : { meta }),
    });
  }
  const requested = typeof raw.activeId === "string" ? raw.activeId : null;
  return {
    version: 1,
    activeId: requested !== null && seen.has(requested) ? requested : null,
    tabs,
  };
}

/** A sessionStorage-backed adapter that neutralizes every persisted title. */
export function createMailTabPersistence(
  storage: TabStorage | null = defaultTabStorage(),
  key = TABS_STORAGE_KEY,
): TabPersistence<MailTabMeta> {
  return {
    load(): SerializedTabState<MailTabMeta> | null {
      if (!storage) return null;
      try {
        const raw = storage.getItem(key);
        return raw === null ? null : normalizeSerializedState(JSON.parse(raw) as unknown);
      } catch {
        return null;
      }
    },
    save(state: SerializedTabState<MailTabMeta>): void {
      if (!storage) return;
      const tabs = state.tabs.map((entry) => ({
        ...entry,
        title: neutralTabTitle(entry.kind),
        dirty: false,
        ...(entry.meta === undefined ? {} : { meta: sanitizeMeta(entry.meta) }),
      }));
      storage.setItem(key, JSON.stringify({ version: 1, activeId: state.activeId, tabs }));
    },
  };
}

export interface MailTabsOptions {
  storage?: TabStorage | null;
  storageKey?: string;
  maxTabs?: number;
  idGenerator?: () => string;
  canClose?: (tab: MailTabRecord) => boolean | Promise<boolean>;
  onPersistenceError?: (error: unknown) => void;
}

/** Build the mail tab store (default cap: 16 documents). */
export function createMailTabs(options: MailTabsOptions = {}): MailTabStore {
  const storeOptions: TabStoreOptions<MailTabMeta> = {
    maxTabs: options.maxTabs ?? 16,
    ...(options.idGenerator ? { idGenerator: options.idGenerator } : {}),
    ...(options.canClose ? { canClose: options.canClose } : {}),
    persistence: createMailTabPersistence(options.storage === undefined ? defaultTabStorage() : options.storage, options.storageKey),
    shouldPersist,
    serializeMeta: (tab) => sanitizeMeta(tab.meta),
    ...(options.onPersistenceError ? { onPersistenceError: options.onPersistenceError } : {}),
  };
  return createTabStore<MailTabMeta>(storeOptions);
}

export interface CloseCleanup<T> {
  /** Called synchronously before `close()` is awaited. */
  capture(tab: MailTabRecord): T;
  /** Called only after the tab actually closed. */
  dispose(handle: T): void;
}

/**
 * Close a tab with the pre-close capture rule. Capturing before the await is
 * the whole point: `canClose` may open a dialog and yield, and the tab record
 * (plus its panel handle) must not be looked up afterwards.
 */
export async function closeMailTab<T>(
  store: MailTabStore,
  id: string,
  cleanup: CloseCleanup<T>,
  options: { force?: boolean } = {},
): Promise<CloseTabResult> {
  const tab = store.get(id);
  if (tab === undefined) return { ok: false, reason: "not_found" };
  const handle = cleanup.capture(tab);
  const result = await store.close(id, options);
  if (result.ok) cleanup.dispose(handle);
  return result;
}

/** The subset of a KeyboardEvent the browser-safe shortcut reader needs. */
export interface ShortcutEvent {
  altKey: boolean;
  shiftKey: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  code: string;
}

export type TabShortcut =
  | { type: "close" }
  | { type: "next" }
  | { type: "prev" }
  | { type: "activate"; index: number };

/**
 * Alt+Shift+W / [ / ] / 1..9. Uses `code`, so the bracket keys work on
 * layouts where Shift changes the produced character. The caller decides
 * whether the event target is editable or a dialog is open.
 */
export function mailTabsShortcut(event: ShortcutEvent): TabShortcut | null {
  if (!event.altKey || !event.shiftKey || event.ctrlKey === true || event.metaKey === true) return null;
  if (event.code === "KeyW") return { type: "close" };
  if (event.code === "BracketLeft") return { type: "prev" };
  if (event.code === "BracketRight") return { type: "next" };
  const digit = /^Digit([1-9])$/.exec(event.code);
  return digit ? { type: "activate", index: Number(digit[1]) } : null;
}

export interface BeforeUnloadTarget {
  addEventListener(type: "beforeunload", listener: (event: BeforeUnloadEventLike) => void): void;
  removeEventListener(type: "beforeunload", listener: (event: BeforeUnloadEventLike) => void): void;
}

export interface BeforeUnloadEventLike {
  preventDefault(): void;
  returnValue?: string;
}

/**
 * Ask the browser to confirm a reload/close only when a compose tab has
 * unsaved edits. The handler is passive when every tab is clean.
 */
export function installBeforeUnload(store: MailTabStore, target: BeforeUnloadTarget): () => void {
  const listener = (event: BeforeUnloadEventLike): void => {
    if (!store.snapshot().hasDirty) return;
    event.preventDefault();
    event.returnValue = "";
  };
  target.addEventListener("beforeunload", listener);
  return () => target.removeEventListener("beforeunload", listener);
}
