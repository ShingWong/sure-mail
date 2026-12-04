// The one message-row upsert, shared by imap.fetch/imap.sync and the
// plugin's `message.ingest` path (D25). SQL stays core-owned: hosts only
// execute the emitted store.exec effects.

import { Json } from "../json/value.ts";
import { stringifyJson } from "../json/stringify.ts";
import { Op, Runtime } from "../runtime/ops.ts";
import { emitSql } from "./handler.ts";

/** Every account store is named `account:<id>` (see store/layout.ts). */
export function messageStoreName(account: i32): string {
  return "account:" + (<i64>account).toString();
}

/**
 * Upsert one message row. COALESCE preserves bodies across passes, so a
 * header-only sync followed by a full fetch fills in the body rather than
 * erasing it. The FTS triggers on `messages` maintain the search index.
 */
export function emitMessageUpsert(
  runtime: Runtime,
  op: Op,
  store: string,
  account: i32,
  folder: string,
  uid: i32,
  flags: Json,
  internaldate: Json,
  size: i32,
  headers: Json,
  subject: string,
  fromaddr: string,
  toaddr: string,
  threadKey: string,
  bodyText: Json,
  bodyHtml: Json,
  attachments: Json,
  raw: Json,
  messageId: string,
  hash: string,
): i32 {
  const sql =
    "INSERT INTO messages (account, folder, uid, flags, internaldate, size, headers, subject, fromaddr, toaddr, thread_key, body_text, body_html, attachments, raw, message_id, content_hash) " +
    "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) " +
    "ON CONFLICT(account, folder, uid) DO UPDATE SET " +
    "flags = excluded.flags, " +
    "internaldate = COALESCE(excluded.internaldate, messages.internaldate), " +
    "size = COALESCE(excluded.size, messages.size), " +
    "headers = COALESCE(excluded.headers, messages.headers), " +
    "subject = COALESCE(excluded.subject, messages.subject), " +
    "fromaddr = COALESCE(excluded.fromaddr, messages.fromaddr), " +
    "toaddr = COALESCE(excluded.toaddr, messages.toaddr), " +
    "thread_key = COALESCE(excluded.thread_key, messages.thread_key), " +
    "body_text = COALESCE(excluded.body_text, messages.body_text), " +
    "body_html = COALESCE(excluded.body_html, messages.body_html), " +
    "attachments = COALESCE(excluded.attachments, messages.attachments), " +
    "raw = COALESCE(excluded.raw, messages.raw), " +
    "message_id = COALESCE(excluded.message_id, messages.message_id), " +
    "content_hash = COALESCE(excluded.content_hash, messages.content_hash)";
  const params = Json.emptyArr();
  params.push(Json.ofInt(account));
  params.push(Json.ofStr(folder));
  params.push(Json.ofInt(uid));
  params.push(Json.ofStr(stringifyJson(flags)));
  params.push(internaldate);
  params.push(size >= 0 ? Json.ofInt(size) : Json.nil());
  params.push(Json.ofStr(stringifyJson(headers)));
  params.push(Json.ofStr(subject));
  params.push(Json.ofStr(fromaddr));
  params.push(Json.ofStr(toaddr));
  params.push(Json.ofStr(threadKey));
  params.push(bodyText);
  params.push(bodyHtml);
  params.push(attachments);
  params.push(raw);
  params.push(messageId.length > 0 ? Json.ofStr(messageId) : Json.nil());
  params.push(Json.ofStr(hash));
  return emitSql(runtime, op, store, sql, params);
}
