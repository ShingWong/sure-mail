// Named store queries: the CLI and IMAP handlers never invent SQL — they
// pick a query by name and the core owns the statement. Writes are emitted
// directly by the handlers (schema.ts is the single schema source).

import { FTS_SEARCH_SQL } from "./fts.generated";
import { Json } from "../json/value.ts";
import { accountKey, folderKey } from "./schema.ts";

class Query {
  sql: string = "";
  params: Json = Json.emptyArr();

  constructor(sql: string, params: Json) {
    this.sql = sql;
    this.params = params;
  }
}

function p(): Json {
  return Json.emptyArr();
}

function arr1(a: Json): Json {
  const out = Json.emptyArr();
  out.push(a);
  return out;
}

function arr2(a: Json, b: Json): Json {
  const out = Json.emptyArr();
  out.push(a);
  out.push(b);
  return out;
}

function arr3(a: Json, b: Json, c: Json): Json {
  const out = Json.emptyArr();
  out.push(a);
  out.push(b);
  out.push(c);
  return out;
}

/** Resolve a named query; null when the name or args are invalid. */
export function namedQuery(name: string, args: Json): Query | null {
  if (name == "accounts") {
    return new Query(
      'SELECT CAST(id AS INTEGER) AS id, address, host, port, tls, "user", auth, password, setup_source, smtp_host, smtp_port, socket_type, smtp_socket_type FROM accounts ORDER BY id',
      p(),
    );
  }
  if (name == "folders") {
    const account = args.getNum("account", -1);
    if (account < 0) return null;
    return new Query(
      "SELECT id, path, name, delimiter, flags, uidvalidity, last_seen_uid FROM folders WHERE account_id = ? ORDER BY path",
      arr1(Json.ofStr(accountKey(account))),
    );
  }
  if (name == "folder_meta") {
    const account = args.getNum("account", -1);
    const folder = args.getString("folder", "");
    if (account < 0 || folder.length == 0) return null;
    return new Query(
      "SELECT uidvalidity, last_seen_uid FROM folders WHERE account_id = ? AND path = ?",
      arr2(Json.ofStr(accountKey(account)), Json.ofStr(folder)),
    );
  }
  if (name == "messages") {
    const account = args.getNum("account", -1);
    const folder = args.getString("folder", "");
    if (account < 0 || folder.length == 0) return null;
    const limit = <i32>args.getNum("limit", 50);
    const unread = args.getBool("unread", false);
    const base =
      "SELECT l.uid, l.flags, l.internaldate, l.size, m.subject, m.fromaddr, m.thread_id, m.id AS message_id " +
      "FROM message_locations l JOIN messages m ON m.id = l.message_id " +
      "WHERE l.account_id = ? AND l.folder_id = ?";
    const sql = unread
      ? base + " AND l.flags NOT LIKE '%\\Seen%' ORDER BY l.uid DESC LIMIT ?"
      : base + " ORDER BY l.uid DESC LIMIT ?";
    return new Query(sql, arr3(Json.ofStr(accountKey(account)), Json.ofStr(folderKey(account, folder)), Json.ofInt(<i64>limit)));
  }
  if (name == "message") {
    const account = args.getNum("account", -1);
    const folder = args.getString("folder", "");
    const uid = args.getNum("uid", -1);
    if (account < 0 || folder.length == 0 || uid < 0) return null;
    return new Query(
      "SELECT l.uid, l.flags, l.internaldate, l.size, m.headers, m.subject, m.fromaddr, m.toaddr, " +
        "m.thread_id, m.body_text, m.body_html, m.attachments, m.raw, " +
        "m.id AS message_id, m.message_id AS rfc_message_id, m.identity_kind, " +
        "m.in_reply_to, m.references_hdr " +
        "FROM messages m JOIN message_locations l ON l.message_id = m.id " +
        "WHERE l.account_id = ? AND l.folder_id = ? AND l.uid = ?",
      arr3(Json.ofStr(accountKey(account)), Json.ofStr(folderKey(account, folder)), Json.ofInt(<i64>uid)),
    );
  }
  if (name == "inbound_messages") {
    const account = args.getNum("account", -1);
    if (account < 0) return null;
    const folder = args.getString("folder", "");
    const limit = <i32>args.getNum("limit", 100);
    const unread = args.getBool("unread", false);
    const hasAttachments = args.getBool("hasAttachments", false);
    const since = args.getNum("since", -1);
    const before = args.getNum("before", -1);
    let sql =
      "SELECT m.id AS id, m.account_id AS account_id, f.path AS folder, " +
      "l.uid, l.uidvalidity, l.internaldate, l.size, l.flags, " +
      "m.thread_id, m.message_id AS rfc_message_id, m.in_reply_to, " +
      "m.references_hdr, m.headers, m.subject, m.fromaddr, m.toaddr, " +
      "m.ccaddr, m.attachments, m.created_at " +
      "FROM messages m JOIN message_locations l ON l.message_id = m.id " +
      "JOIN folders f ON f.id = l.folder_id WHERE l.account_id = ?";
    const params = Json.emptyArr();
    params.push(Json.ofStr(accountKey(account)));
    if (folder.length > 0) {
      sql += " AND l.folder_id = ?";
      params.push(Json.ofStr(folderKey(account, folder)));
    }
    if (since >= 0) {
      sql += " AND COALESCE(l.internaldate, m.created_at) >= ?";
      params.push(Json.ofInt(<i64>since));
    }
    if (before >= 0) {
      sql += " AND COALESCE(l.internaldate, m.created_at) < ?";
      params.push(Json.ofInt(<i64>before));
    }
    if (unread) sql += " AND l.flags NOT LIKE '%\\Seen%'";
    if (hasAttachments) sql += " AND m.attachments NOT IN ('[]', '')";
    sql += " ORDER BY COALESCE(l.internaldate, m.created_at) DESC, l.uid DESC LIMIT ?";
    params.push(Json.ofInt(<i64>limit));
    return new Query(sql, params);
  }
  if (name == "message_by_id") {
    const account = args.getNum("account", -1);
    const id = args.getString("id", "");
    if (account < 0 || id.length == 0) return null;
    return new Query(
      "SELECT m.id AS id, m.account_id AS account_id, f.path AS folder, " +
        "l.uid, l.uidvalidity, l.internaldate, l.size, l.flags, " +
        "m.thread_id, m.message_id AS rfc_message_id, m.identity_kind, m.in_reply_to, " +
        "m.references_hdr, m.headers, m.subject, m.fromaddr, m.toaddr, " +
        "m.ccaddr, m.bccaddr, m.reply_to, m.body_text, m.body_html, " +
        "m.attachments, m.raw, m.created_at " +
        "FROM messages m LEFT JOIN message_locations l ON l.message_id = m.id " +
        "LEFT JOIN folders f ON f.id = l.folder_id " +
        "WHERE m.account_id = ? AND m.id = ? " +
        "ORDER BY COALESCE(l.internaldate, m.created_at) ASC LIMIT 1",
      arr2(Json.ofStr(accountKey(account)), Json.ofStr(id)),
    );
  }
  if (name == "thread") {
    const threadId = args.getString("thread_id", "");
    if (threadId.length == 0) return null;
    return new Query(
      "SELECT m.thread_id AS id, m.account_id, " +
        "substr(m.thread_id, length(m.account_id) + 2) AS root_message_id, " +
        "(SELECT m2.subject FROM messages m2 WHERE m2.thread_id = m.thread_id ORDER BY m2.created_at LIMIT 1) AS subject, " +
        "MIN(l.internaldate) AS first_date, MAX(l.internaldate) AS last_date, " +
        "SUM(CASE WHEN l.flags NOT LIKE '%\\Seen%' THEN 1 ELSE 0 END) AS unread_count, " +
        "SUM(CASE WHEN l.flags LIKE '%\\Flagged%' THEN 1 ELSE 0 END) AS flagged_count " +
        "FROM messages m JOIN message_locations l ON l.message_id = m.id " +
        "WHERE m.thread_id = ? GROUP BY m.thread_id, m.account_id",
      arr1(Json.ofStr(threadId)),
    );
  }
  if (name == "thread_messages") {
    const threadId = args.getString("thread_id", "");
    if (threadId.length == 0) return null;
    const limit = <i32>args.getNum("limit", 500);
    return new Query(
      "SELECT m.id, m.thread_id, m.message_id, m.subject, m.fromaddr, m.toaddr, m.headers, " +
        "m.body_text, m.body_html, m.attachments, m.in_reply_to, m.references_hdr, " +
        "l.uid, l.folder_id AS folder, l.internaldate, l.flags " +
        "FROM messages m JOIN message_locations l ON l.message_id = m.id " +
        "WHERE m.thread_id = ? ORDER BY l.internaldate ASC, l.uid ASC LIMIT ?",
      arr2(Json.ofStr(threadId), Json.ofInt(<i64>limit)),
    );
  }
  if (name == "search") {
    const q = args.getString("q", "");
    if (q.length == 0) return null;
    const limit = <i32>args.getNum("limit", 50);
    // Quote every whitespace-delimited term so FTS5 metacharacters in
    // user input cannot break the MATCH expression.
    let match = "";
    let i = 0;
    while (i < q.length) {
      while (i < q.length && (q.charCodeAt(i) == 32 || q.charCodeAt(i) == 9)) i++;
      let end = i;
      let term = "";
      while (end < q.length && q.charCodeAt(end) != 32 && q.charCodeAt(end) != 9) {
        const c = q.charAt(end);
        if (c != "\"") term += c; // quotes would break the FTS phrase
        end++;
      }
      if (term.length > 0) {
        if (match.length > 0) match += " ";
        match += '"' + term + '"';
      }
      i = end;
    }
    if (match.length == 0) return null;
    return new Query(
      FTS_SEARCH_SQL,
      arr2(Json.ofStr(match), Json.ofInt(<i64>limit)),
    );
  }
  // -- retention (D23, schema v5) -------------------------------------------
  // Core-owned reads for the eviction planner. The host never supplies SQL.
  if (name == "retention_candidates") {
    const cutoff = <i64>args.getNum("cutoff", 0);
    const account = <i32>args.getNum("account", -1);
    const folder = args.getString("folder", "");
    let sql =
      "SELECT CAST(l.account_id AS INTEGER) AS account, l.folder_id AS folder, l.uid, l.uidvalidity, " +
      "l.flags, l.internaldate, l.size, l.durability, l.payload_level, l.message_id " +
      "FROM message_locations l WHERE l.internaldate IS NOT NULL AND l.internaldate <= ?";
    const params = Json.emptyArr();
    params.push(Json.ofInt(cutoff));
    if (account >= 0) {
      sql += " AND l.account_id = ?";
      params.push(Json.ofStr(accountKey(account)));
    }
    if (folder.length > 0) {
      sql += " AND l.folder_id = ?";
      params.push(Json.ofStr(folderKey(account, folder)));
    }
    sql += " ORDER BY l.internaldate ASC, l.uid ASC";
    return new Query(sql, params);
  }
  if (name == "retention_usage") {
    const account = <i32>args.getNum("account", -1);
    if (account < 0) {
      return new Query("SELECT COALESCE(SUM(size),0) AS bytes, COUNT(*) AS rows FROM message_locations", p());
    }
    return new Query(
      "SELECT COALESCE(SUM(size),0) AS bytes, COUNT(*) AS rows FROM message_locations WHERE account_id = ?",
      arr1(Json.ofStr(accountKey(account))),
    );
  }
  // -- drafts + send audit (v6: text ids, account_id) ---------------------
  if (name == "drafts") {
    const account = args.getNum("account", -1);
    if (account < 0) return null;
    const limit = <i32>args.getNum("limit", 100);
    const status = args.getString("status", "");
    const base =
      "SELECT id, subject, fromaddr, toaddrs, ccaddrs, bccaddrs, status, " +
      "sent_message_id AS message_id, created_at, updated_at FROM drafts WHERE account_id = ?";
    if (status.length > 0) {
      return new Query(
        base + " AND status = ? ORDER BY updated_at DESC LIMIT ?",
        arr3(Json.ofStr(accountKey(account)), Json.ofStr(status), Json.ofInt(<i64>limit)),
      );
    }
    return new Query(
      base + " ORDER BY updated_at DESC LIMIT ?",
      arr2(Json.ofStr(accountKey(account)), Json.ofInt(<i64>limit)),
    );
  }
  if (name == "draft") {
    const account = args.getNum("account", -1);
    const id = args.getString("id", "");
    if (account < 0 || id.length == 0) return null;
    return new Query(
      "SELECT id, CAST(account_id AS INTEGER) AS account, mode, subject, fromaddr, toaddrs, " +
        "ccaddrs, bccaddrs, body_text, attachments, in_reply_to, references_hdr, status, " +
        "sent_message_id AS message_id, created_at, updated_at FROM drafts " +
        "WHERE account_id = ? AND id = ?",
      arr2(Json.ofStr(accountKey(account)), Json.ofStr(id)),
    );
  }
  if (name == "draft_save") {
    // INSERT (no id) or UPDATE (id given), returning the stored id. The text
    // id is generated by SQLite for a new draft, so no INSERT rowid is involved.
    const account = args.getNum("account", -1);
    if (account < 0) return null;
    const id = args.getString("id", "");
    const mode = args.getString("mode", "new");
    const subject = args.getString("subject", "");
    const fromaddr = args.getString("fromaddr", "");
    const toaddrs = args.getString("toaddrs", "[]");
    const ccaddrs = args.getString("ccaddrs", "[]");
    const bccaddrs = args.getString("bccaddrs", "[]");
    const bodyText = args.getString("body_text", "");
    const attachments = args.getString("attachments", "[]");
    const inReplyTo = args.getString("in_reply_to", "");
    const referencesHdr = args.getString("references_hdr", "");
    const now = <i64>args.getNum("now", 0);
    if (id.length == 0) {
      const params = Json.emptyArr();
      params.push(Json.ofStr(accountKey(account)));
      params.push(Json.ofStr(accountKey(account)));
      params.push(Json.ofStr(mode));
      params.push(inReplyTo.length > 0 ? Json.ofStr(inReplyTo) : Json.nil());
      params.push(referencesHdr.length > 0 ? Json.ofStr(referencesHdr) : Json.nil());
      params.push(Json.ofStr(subject));
      params.push(Json.ofStr(fromaddr));
      params.push(Json.ofStr(toaddrs));
      params.push(Json.ofStr(ccaddrs));
      params.push(Json.ofStr(bccaddrs));
      params.push(Json.ofStr(bodyText));
      params.push(Json.ofStr(attachments));
      params.push(Json.ofInt(now));
      params.push(Json.ofInt(now));
      return new Query(
        "INSERT INTO drafts (id, account_id, mode, in_reply_to, references_hdr, subject, " +
          "fromaddr, toaddrs, ccaddrs, bccaddrs, body_text, attachments, status, created_at, updated_at) " +
          "VALUES (CAST(? AS TEXT) || ':draft:' || lower(hex(randomblob(8))), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', ?, ?) " +
          "RETURNING id",
        params,
      );
    }
    const params = Json.emptyArr();
    params.push(Json.ofStr(mode));
    params.push(inReplyTo.length > 0 ? Json.ofStr(inReplyTo) : Json.nil());
    params.push(referencesHdr.length > 0 ? Json.ofStr(referencesHdr) : Json.nil());
    params.push(Json.ofStr(subject));
    params.push(Json.ofStr(fromaddr));
    params.push(Json.ofStr(toaddrs));
    params.push(Json.ofStr(ccaddrs));
    params.push(Json.ofStr(bccaddrs));
    params.push(Json.ofStr(bodyText));
    params.push(Json.ofStr(attachments));
    params.push(Json.ofInt(now));
    params.push(Json.ofStr(accountKey(account)));
    params.push(Json.ofStr(id));
    return new Query(
      "UPDATE drafts SET mode = ?, in_reply_to = ?, references_hdr = ?, subject = ?, " +
        "fromaddr = ?, toaddrs = ?, ccaddrs = ?, bccaddrs = ?, body_text = ?, attachments = ?, " +
        "updated_at = ? WHERE account_id = ? AND id = ? RETURNING id",
      params,
    );
  }
  if (name == "draft_mark_sent") {
    const account = args.getNum("account", -1);
    const id = args.getString("id", "");
    const sentAt = <i64>args.getNum("sent_at", 0);
    if (account < 0 || id.length == 0) return null;
    const messageId = args.getString("message_id", "");
    const params = Json.emptyArr();
    params.push(messageId.length > 0 ? Json.ofStr(messageId) : Json.nil());
    params.push(Json.ofInt(sentAt));
    params.push(Json.ofStr(accountKey(account)));
    params.push(Json.ofStr(id));
    return new Query(
      "UPDATE drafts SET status = 'sent', sent_message_id = ?, updated_at = ? " +
        "WHERE account_id = ? AND id = ? RETURNING id",
      params,
    );
  }
  if (name == "draft_delete") {
    const account = args.getNum("account", -1);
    const id = args.getString("id", "");
    if (account < 0 || id.length == 0) return null;
    return new Query(
      "DELETE FROM drafts WHERE account_id = ? AND id = ?",
      arr2(Json.ofStr(accountKey(account)), Json.ofStr(id)),
    );
  }
  if (name == "sent_audit") {
    const account = args.getNum("account", -1);
    if (account < 0) return null;
    const messageId = args.getString("message_id", "");
    const envelope = args.getString("envelope", "{}");
    const subject = args.getString("subject", "");
    const size = <i64>args.getNum("size", 0);
    const queueId = args.getString("queue_id", "");
    const appended = args.getBool("appended", false);
    const sentFolder = args.getString("sent_folder", "");
    const sentUid = args.getNum("sent_uid", -1);
    const sentAt = <i64>args.getNum("sent_at", 0);
    const params = Json.emptyArr();
    params.push(Json.ofStr(accountKey(account))); // id expression
    params.push(Json.ofStr(accountKey(account))); // account_id
    params.push(messageId.length > 0 ? Json.ofStr(messageId) : Json.nil());
    params.push(Json.ofStr(envelope));
    params.push(Json.ofStr(subject));
    params.push(Json.ofInt(size));
    params.push(queueId.length > 0 ? Json.ofStr(queueId) : Json.nil());
    params.push(appended ? Json.ofInt(1) : Json.ofInt(0));
    params.push(sentFolder.length > 0 ? Json.ofStr(sentFolder) : Json.nil());
    params.push(sentUid >= 0 ? Json.ofInt(<i64>sentUid) : Json.nil());
    params.push(Json.ofInt(sentAt));
    return new Query(
      "INSERT INTO sent_messages (id, account_id, message_id, envelope, subject, size, queue_id, " +
        "appended, sent_folder, sent_uid, sent_at) " +
        "VALUES (CAST(? AS TEXT) || ':sent:' || lower(hex(randomblob(8))), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
        "RETURNING id",
      params,
    );
  }
  if (name == "sent_messages") {
    const account = args.getNum("account", -1);
    if (account < 0) return null;
    const limit = <i32>args.getNum("limit", 50);
    return new Query(
      "SELECT id, message_id, envelope, subject, size, queue_id, appended, sent_folder, sent_uid, sent_at " +
        "FROM sent_messages WHERE account_id = ? ORDER BY sent_at DESC LIMIT ?",
      arr2(Json.ofStr(accountKey(account)), Json.ofInt(<i64>limit)),
    );
  }
  return null;
}
