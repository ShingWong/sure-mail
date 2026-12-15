// Core-backed entity stores: sure-state's `createEntityStore` (from
// @shing.wong/sure-state — zero runtime deps) driven by an API that runs
// core.wasm ops (named store queries) rather than HTTP. The local SQLite file
// is the source of truth, so every list re-reads it through the reactor.
import type { MailHost } from "@shing.wong/sure-mail-host-web";
import {
  createEntityStore,
  type EntityStore,
  type EntityStoreState,
  type EntityStoreStore,
} from "@shing.wong/sure-state/core";
import { api } from "./api.ts";
import { runQuery } from "./core.ts";
import {
  toAccount,
  toFolder,
  toMessage,
  toMessageBody,
  toThreadMessage,
  toThreadSummary,
  type AccountRow,
  type FolderRow,
  type MessageBody,
  type MessageRow,
  type ThreadMessage,
  type ThreadSummary,
} from "./rows.ts";

export const REGISTRY = "registry";

/**
 * A store as `createEntityStore` returns it: the entity API plus the external
 * store surface (`getState`/`setState`/`subscribe`).
 */
export type CoreEntityStore<T extends { id: string }> = EntityStore<T, Partial<T>, Partial<T>> &
  EntityStoreStore<EntityStoreState<T>>;

/**
 * Publish items read straight from the authoritative local core, with no API
 * round-trip (the core-result seed path: the CLI boots the same way,
 * registry rows -> `core.init`).
 */
export function publish<T>(store: EntityStoreStore<EntityStoreState<T>>, items: T[]): void {
  store.setState({ items, isLoading: false, error: null });
}

// `server-first` is deliberate: the local store is authoritative, so after a
// write we re-read rather than trust an optimistic echo.
const CORE_SYNC = { sync: "server-first" } as const;

export function accountStore(host: MailHost): CoreEntityStore<AccountRow> {
  return createEntityStore<AccountRow>({
    name: "accounts",
    ...CORE_SYNC,
    api: api<AccountRow>({
      list: async () => (await runQuery(host, REGISTRY, "accounts")).rows.map(toAccount),
    }),
  });
}

export function folderStore(host: MailHost, accountId: number): CoreEntityStore<FolderRow> {
  const store = `account:${accountId}`;
  const args = { account: accountId };
  return createEntityStore<FolderRow>({
    name: "folders",
    ...CORE_SYNC,
    api: api<FolderRow>({
      list: async () => (await runQuery(host, store, "folders", args)).rows.map(toFolder),
    }),
  });
}

export function messageStore(host: MailHost, accountId: number, folder: string, limit = 100): CoreEntityStore<MessageRow> {
  const store = `account:${accountId}`;
  const args = { account: accountId, folder, limit };
  return createEntityStore<MessageRow>({
    name: "messages",
    ...CORE_SYNC,
    api: api<MessageRow>({
      list: async () => (await runQuery(host, store, "messages", args)).rows.map((row) => toMessage(row, folder)),
    }),
  });
}

/** One full message body + attachment metadata for the reading pane. */
export async function loadMessageBody(
  host: MailHost,
  accountId: number,
  folder: string,
  uid: number,
): Promise<MessageBody | null> {
  const result = await runQuery(host, `account:${accountId}`, "message", { account: accountId, folder, uid });
  const row = result.rows[0];
  return row ? toMessageBody(row, folder) : null;
}

/** Local full-text search (FTS5) across the account's stored messages. */
export async function searchMessages(
  host: MailHost,
  accountId: number,
  q: string,
  limit = 50,
): Promise<MessageRow[]> {
  const result = await runQuery(host, `account:${accountId}`, "search", { q, limit });
  return result.rows.map((row) => toMessage(row, String(row.folder ?? "")));
}

/** Load one conversation: summary plus its messages, oldest first. */
export async function loadThread(
  host: MailHost,
  accountId: number,
  threadId: string,
  limit = 500,
): Promise<{ thread: ThreadSummary; messages: ThreadMessage[] } | null> {
  const store = `account:${accountId}`;
  const [summary, messages] = await Promise.all([
    runQuery(host, store, "thread", { thread_id: threadId }),
    runQuery(host, store, "thread_messages", { thread_id: threadId, limit }),
  ]);
  const row = summary.rows[0];
  if (!row) return null;
  return {
    thread: toThreadSummary(row),
    messages: messages.rows.map(toThreadMessage),
  };
}

export interface DraftInput {
  /** Omit for a new draft; pass the stored id to update in place. */
  id?: string;
  account: number;
  mode?: "new" | "reply" | "replyAll" | "forward";
  subject: string;
  fromaddr: string;
  toaddrs: string;
  ccaddrs?: string;
  bccaddrs?: string;
  body_text: string;
  attachments?: string;
  in_reply_to?: string;
  references_hdr?: string;
  now: number;
}

/** Save a compose draft; returns the stored draft id. */
export async function saveDraft(host: MailHost, input: DraftInput): Promise<string> {
  const result = await runQuery(host, `account:${input.account}`, "draft_save", {
    id: input.id ?? "",
    account: input.account,
    mode: input.mode ?? "new",
    subject: input.subject,
    fromaddr: input.fromaddr,
    toaddrs: input.toaddrs,
    ccaddrs: input.ccaddrs ?? "[]",
    bccaddrs: input.bccaddrs ?? "[]",
    body_text: input.body_text,
    attachments: input.attachments ?? "[]",
    in_reply_to: input.in_reply_to ?? "",
    references_hdr: input.references_hdr ?? "",
    now: input.now,
  });
  const row = result.rows[0];
  const id = row && typeof row.id === "string" ? row.id : "";
  if (id.length === 0) throw new Error("draft_save returned no id");
  return id;
}

/** Load one draft by its stored id. */
export async function loadDraft(
  host: MailHost,
  accountId: number,
  draftId: string,
): Promise<Record<string, unknown> | null> {
  const result = await runQuery(host, `account:${accountId}`, "draft", {
    account: accountId,
    id: draftId,
  });
  return result.rows[0] ?? null;
}

/** List drafts for an account, newest first. */
export async function listDrafts(
  host: MailHost,
  accountId: number,
  limit = 100,
  status?: string,
): Promise<Record<string, unknown>[]> {
  const args: Record<string, unknown> = { account: accountId, limit };
  if (status) args.status = status;
  const result = await runQuery(host, `account:${accountId}`, "drafts", args);
  return result.rows;
}

/** Delete a draft; true when a row was removed. */
export async function deleteDraft(
  host: MailHost,
  accountId: number,
  draftId: string,
): Promise<boolean> {
  const result = await runQuery(host, `account:${accountId}`, "draft_delete", {
    account: accountId,
    id: draftId,
  });
  return result.changes > 0;
}

/** Mark a draft sent and record its RFC 5322 Message-ID. */
export async function markDraftSent(
  host: MailHost,
  accountId: number,
  draftId: string,
  sentAt: number,
  messageId = "",
): Promise<string | null> {
  const result = await runQuery(host, `account:${accountId}`, "draft_mark_sent", {
    account: accountId,
    id: draftId,
    message_id: messageId,
    sent_at: sentAt,
  });
  const row = result.rows[0];
  return row && typeof row.id === "string" ? row.id : null;
}
