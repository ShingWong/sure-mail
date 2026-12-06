// The one message write, shared by imap.fetch/imap.sync and the plugin's
// `message.ingest` path (D25). SQL stays core-owned: hosts only execute the
// emitted store.exec effects.
//
// v6 splits the logical message from its mailbox copies:
//   messages          one row per RFC 5322 message
//   message_locations one row per (account, folder, uidvalidity, uid)
// The message id and identity kind are fixed at first insert; a later sync
// that sees the same message through another rule updates the copy, not the id.

import { Json } from "../json/value.ts";
import { stringifyJson } from "../json/stringify.ts";
import { now_ms } from "../runtime/ports.ts";
import { Op, Runtime } from "../runtime/ops.ts";
import { emitSql } from "./handler.ts";
import { accountKey, folderKey } from "./schema.ts";

/** Every account store is named `account:<id>` (see store/layout.ts). */
export function messageStoreName(account: i32): string {
  return "account:" + (<i64>account).toString();
}

/** Normalize an RFC 5322 Message-ID to the stored form (no brackets, lower). */
function normalizeMessageId(value: string): string {
  let id = value.trim().toLowerCase();
  const open = id.indexOf("<");
  const close = id.indexOf(">", open + 1);
  if (open >= 0 && close > open + 1) {
    id = id.substring(open + 1, close).trim();
  } else {
    while (id.startsWith("<")) id = id.substring(1);
    while (id.endsWith(">")) id = id.substring(0, id.length - 1);
    id = id.trim();
  }
  return id;
}

function textOrNull(value: string): Json {
  return value.length > 0 ? Json.ofStr(value) : Json.nil();
}

/**
 * Upsert the logical message and its mailbox copy. Returns the number of
 * store.exec effects emitted: callers must count both, because the location
 * write can fail independently of the message write.
 */
export function emitMessageUpsert(
  runtime: Runtime,
  op: Op,
  store: string,
  account: i32,
  folder: string,
  uid: i32,
  uidvalidity: i32,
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
  source: string = "imap",
): i32 {
  const accountId = accountKey(account);
  const folderId = folderKey(account, folder);
  const normalizedId = normalizeMessageId(messageId);
  const normalizedHash = hash.trim();

  let messageKey = "";
  let identityKind = "";
  if (normalizedId.length > 0) {
    messageKey = accountId + ":" + normalizedId;
    identityKind = "message-id";
  } else if (normalizedHash.length > 0) {
    messageKey = accountId + ":content:" + normalizedHash;
    identityKind = "content-hash";
  } else {
    messageKey = accountId + ":location:" + folder + ":" + (<i64>uidvalidity).toString() + ":" + (<i64>uid).toString();
    identityKind = "location";
  }

  const root = normalizeMessageId(threadKey).length > 0
    ? normalizeMessageId(threadKey)
    : normalizedId.length > 0
      ? normalizedId
      : messageKey;
  const threadId = accountId + ":" + root;

  const inReplyTo = normalizeMessageId(headers.getString("inReplyTo", ""));
  const references = headers.getString("references", "");
  const createdAt = <i64>now_ms();

  const folderParams = Json.emptyArr();
  folderParams.push(Json.ofStr(folderId));
  folderParams.push(Json.ofStr(accountId));
  folderParams.push(Json.ofStr(folder));
  folderParams.push(Json.ofStr(folder));
  emitSql(
    runtime,
    op,
    store,
    "INSERT INTO folders (id, account_id, path, name) VALUES (?,?,?,?) " +
      "ON CONFLICT(id) DO NOTHING",
    folderParams,
  );

  const messageSql =
    "INSERT INTO messages (id, account_id, thread_id, message_id, content_hash, identity_kind, " +
    "in_reply_to, references_hdr, headers, subject, fromaddr, toaddr, ccaddr, bccaddr, reply_to, " +
    "body_text, body_html, attachments, raw, created_at) " +
    "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) " +
    "ON CONFLICT(id) DO UPDATE SET " +
    "thread_id = COALESCE(excluded.thread_id, messages.thread_id), " +
    "message_id = COALESCE(excluded.message_id, messages.message_id), " +
    "content_hash = COALESCE(excluded.content_hash, messages.content_hash), " +
    "in_reply_to = COALESCE(excluded.in_reply_to, messages.in_reply_to), " +
    "references_hdr = COALESCE(excluded.references_hdr, messages.references_hdr), " +
    "headers = COALESCE(excluded.headers, messages.headers), " +
    "subject = COALESCE(excluded.subject, messages.subject), " +
    "fromaddr = COALESCE(excluded.fromaddr, messages.fromaddr), " +
    "toaddr = COALESCE(excluded.toaddr, messages.toaddr), " +
    "ccaddr = COALESCE(excluded.ccaddr, messages.ccaddr), " +
    "bccaddr = COALESCE(excluded.bccaddr, messages.bccaddr), " +
    "reply_to = COALESCE(excluded.reply_to, messages.reply_to), " +
    "body_text = COALESCE(excluded.body_text, messages.body_text), " +
    "body_html = COALESCE(excluded.body_html, messages.body_html), " +
    "attachments = COALESCE(excluded.attachments, messages.attachments), " +
    "raw = COALESCE(excluded.raw, messages.raw)";

  const messageParams = Json.emptyArr();
  messageParams.push(Json.ofStr(messageKey));
  messageParams.push(Json.ofStr(accountId));
  messageParams.push(Json.ofStr(threadId));
  messageParams.push(textOrNull(normalizedId));
  messageParams.push(textOrNull(normalizedHash));
  messageParams.push(Json.ofStr(identityKind));
  messageParams.push(textOrNull(inReplyTo));
  messageParams.push(textOrNull(references));
  messageParams.push(Json.ofStr(stringifyJson(headers)));
  messageParams.push(Json.ofStr(subject));
  messageParams.push(Json.ofStr(fromaddr));
  messageParams.push(Json.ofStr(toaddr));
  messageParams.push(Json.nil());
  messageParams.push(Json.nil());
  messageParams.push(Json.nil());
  messageParams.push(bodyText);
  messageParams.push(bodyHtml);
  messageParams.push(Json.ofStr(stringifyJson(attachments)));
  messageParams.push(raw);
  messageParams.push(Json.ofInt(createdAt));
  emitSql(runtime, op, store, messageSql, messageParams);

  const locationId =
    accountId + ":" + folder + ":" + (<i64>uidvalidity).toString() + ":" + (<i64>uid).toString();
  const locationSql =
    "INSERT INTO message_locations (id, message_id, account_id, folder_id, uid, uidvalidity, " +
    "internaldate, size, flags, durability, payload_level, source) " +
    "VALUES (?,?,?,?,?,?,?,?,?,?,?,?) " +
    "ON CONFLICT(id) DO UPDATE SET " +
    "internaldate = COALESCE(excluded.internaldate, message_locations.internaldate), " +
    "size = COALESCE(excluded.size, message_locations.size), " +
    "flags = excluded.flags, " +
    "durability = excluded.durability, " +
    "payload_level = excluded.payload_level, " +
    "source = COALESCE(excluded.source, message_locations.source)";

  const locationParams = Json.emptyArr();
  locationParams.push(Json.ofStr(locationId));
  locationParams.push(Json.ofStr(messageKey));
  locationParams.push(Json.ofStr(accountId));
  locationParams.push(Json.ofStr(folderId));
  locationParams.push(Json.ofInt(<i64>uid));
  locationParams.push(Json.ofInt(<i64>uidvalidity));
  locationParams.push(internaldate);
  locationParams.push(size >= 0 ? Json.ofInt(<i64>size) : Json.nil());
  locationParams.push(Json.ofStr(stringifyJson(flags)));
  locationParams.push(Json.ofStr("local-only"));
  locationParams.push(Json.ofInt(3));
  locationParams.push(Json.ofStr(source));
  emitSql(runtime, op, store, locationSql, locationParams);

  return 3;
}
