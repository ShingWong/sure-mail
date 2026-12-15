// SPDX-License-Identifier: MIT
//
// Reference MailPort adapter for sure-mail (@shing.wong/sure-mail-model
// mail-port.v1). It is driver-shaped like the send flow: outbound mail runs
// through `sendComposed` (mime.build -> smtp.send -> Sent append -> audit),
// while inbound attachment ingestion only reads the local store via core-owned
// named queries and the pure mime.parse op.
//
// The exported types mirror the model contract structurally so this package
// stays zero-import; a host can assign the result to the model's `MailPort`.

import { sendComposed, type OpDriver } from "./send.ts";

export interface MailPortAddress {
  name?: string | null;
  address: string;
}

export interface OutboundAttachment {
  filename: string;
  contentType?: string | null;
  bytes: Uint8Array;
}

export interface OutboundMessage {
  accountId?: string | null;
  from: MailPortAddress;
  to: MailPortAddress[];
  cc?: MailPortAddress[];
  bcc?: MailPortAddress[];
  subject?: string;
  text?: string | null;
  html?: string | null;
  attachments?: OutboundAttachment[];
  inReplyTo?: string | null;
  references?: string[] | string | null;
  date?: string | null;
  messageId?: string | null;
}

export interface OutboundRecipientResult {
  address: string;
  code: number;
  accepted: boolean;
  detail?: string | null;
}

export interface OutboundSendResult {
  messageId: string;
  size: number;
  queueId?: string | null;
  recipients: OutboundRecipientResult[];
  sentFolder: string | null;
  sentUid: number;
  appended: boolean;
  appendNote?: string | null;
  accountId?: string | null;
}

export interface InboundQuery {
  accountId?: string | null;
  folder?: string | null;
  since?: number | null;
  before?: number | null;
  unreadOnly?: boolean;
  hasAttachments?: boolean;
  limit?: number;
}

export interface InboundMessageSummary {
  id: string;
  accountId: string;
  folder: string;
  uid: number;
  uidvalidity: number;
  threadId: string;
  messageId: string | null;
  subject: string;
  from: MailPortAddress | null;
  to: MailPortAddress[];
  date: number | null;
  internalDate: number | null;
  size: number | null;
  flags: string[];
  hasAttachments: boolean;
  attachmentCount: number;
}

export interface InboundAttachmentMetadata {
  filename: string;
  contentType: string;
  size: number;
  disposition?: string | null;
  contentId?: string | null;
  partPath?: string | null;
}

export interface InboundMessage extends InboundMessageSummary {
  inReplyTo: string | null;
  references: string[];
  cc: MailPortAddress[];
  headers: Record<string, string[]>;
  text: string | null;
  html: string | null;
  attachments: InboundAttachmentMetadata[];
  rawAvailable: boolean;
}

export interface InboundAttachment extends InboundAttachmentMetadata {
  bytes: Uint8Array;
}

export interface MailPort {
  sendOutbound(message: OutboundMessage): Promise<OutboundSendResult>;
  listInbound(query?: InboundQuery): Promise<InboundMessageSummary[]>;
  getInbound(messageId: string, accountId?: string | null): Promise<InboundMessage | null>;
  readInboundAttachment(
    messageId: string,
    partPath?: string | null,
    accountId?: string | null,
  ): Promise<InboundAttachment | null>;
  readInboundAttachments(
    messageId: string,
    accountId?: string | null,
  ): Promise<InboundAttachment[]>;
}

export interface SureMailPortOptions {
  /** Default account id (numeric string/number) or address. */
  account?: string | number | null;
  /** Default per-op timeout forwarded to the driver. */
  timeoutMs?: number;
}

const B64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

function bytesToBase64(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i] ?? 0;
    const b1 = bytes[i + 1];
    const b2 = bytes[i + 2];
    out += B64_ALPHABET[b0 >> 2];
    out += B64_ALPHABET[((b0 & 3) << 4) | ((b1 ?? 0) >> 4)];
    out += b1 === undefined ? "=" : B64_ALPHABET[((b1 & 15) << 2) | ((b2 ?? 0) >> 6)];
    out += b2 === undefined ? "=" : B64_ALPHABET[b2 & 63];
  }
  return out;
}

function base64ToBytes(value: string): Uint8Array {
  const clean = value.replace(/\s+/g, "");
  if (clean.length === 0) return new Uint8Array(0);
  if (clean.length % 4 !== 0 || /[^A-Za-z0-9+/=]/.test(clean)) {
    throw new Error("sure-mail: invalid base64 attachment payload");
  }
  let pad = 0;
  if (clean.endsWith("==")) pad = 2;
  else if (clean.endsWith("=")) pad = 1;
  const out = new Uint8Array((clean.length / 4) * 3 - pad);
  let o = 0;
  for (let i = 0; i < clean.length; i += 4) {
    const q0 = B64_ALPHABET.indexOf(clean[i] ?? "");
    const q1 = B64_ALPHABET.indexOf(clean[i + 1] ?? "");
    const q2 = clean[i + 2] === "=" ? 0 : B64_ALPHABET.indexOf(clean[i + 2] ?? "");
    const q3 = clean[i + 3] === "=" ? 0 : B64_ALPHABET.indexOf(clean[i + 3] ?? "");
    if (q0 < 0 || q1 < 0 || q2 < 0 || q3 < 0) {
      throw new Error("sure-mail: invalid base64 attachment payload");
    }
    const acc = (q0 << 18) | (q1 << 12) | (q2 << 6) | q3;
    if (o < out.length) out[o++] = (acc >> 16) & 0xff;
    if (o < out.length) out[o++] = (acc >> 8) & 0xff;
    if (o < out.length) out[o++] = acc & 0xff;
  }
  return out;
}

type Row = Record<string, unknown>;

function asRecord(value: unknown): Row | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Row)
    : null;
}

function asRows(value: unknown): Row[] {
  if (!Array.isArray(value)) return [];
  return value.map(asRecord).filter((row): row is Row => row !== null);
}

function str(value: unknown, fallback = ""): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return fallback;
}

function num(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function parseJson(value: unknown): unknown {
  if (typeof value !== "string") return value;
  if (value.trim() === "") return null;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return null;
  }
}

function asAddress(value: unknown): MailPortAddress | null {
  const record = asRecord(value);
  if (!record) return null;
  const address = str(record.address).trim();
  if (address === "") return null;
  const name = typeof record.name === "string" && record.name.length > 0 ? record.name : null;
  return { name, address };
}

function asAddressList(value: unknown): MailPortAddress[] {
  if (!Array.isArray(value)) return [];
  return value.map(asAddress).filter((item): item is MailPortAddress => item !== null);
}

function normalizeMessageId(value: unknown): string | null {
  const raw = str(value).trim();
  if (raw === "") return null;
  const start = raw.indexOf("<");
  const end = start >= 0 ? raw.indexOf(">", start + 1) : -1;
  const inner = start >= 0 && end > start + 1 ? raw.slice(start + 1, end) : raw.replace(/^<+|>+$/g, "");
  const normalized = inner.trim().toLowerCase();
  return normalized === "" ? null : normalized;
}

function normalizeReferences(value: unknown): string[] {
  const source = Array.isArray(value) ? value : typeof value === "string" ? [value] : [];
  const out: string[] = [];
  for (const item of source) {
    const text = str(item);
    const bracketed = text.match(/<[^<>]+>/g);
    if (bracketed) {
      for (const id of bracketed) {
        const normalized = normalizeMessageId(id);
        if (normalized !== null) out.push(normalized);
      }
    } else {
      const normalized = normalizeMessageId(text);
      if (normalized !== null) out.push(normalized);
    }
  }
  return out;
}

function parseDate(value: unknown): number | null {
  const text = str(value).trim();
  if (text === "") return null;
  const parsed = Date.parse(text);
  return Number.isFinite(parsed) ? parsed : null;
}

function normalizeFlags(value: unknown): string[] {
  const parsed = parseJson(value);
  const list = Array.isArray(parsed) ? parsed : [];
  const seen = new Set<string>();
  for (const item of list) {
    if (typeof item !== "string") continue;
    let flag = item.trim().toLowerCase();
    while (flag.startsWith("\\")) flag = flag.slice(1);
    if (flag !== "") seen.add(flag);
  }
  return [...seen];
}

function normalizeAttachment(value: unknown): InboundAttachmentMetadata | null {
  const record = asRecord(value);
  if (!record) return null;
  const filename = str(record.filename).trim() || "attachment";
  const contentType = str(record.contentType).trim() || "application/octet-stream";
  const size = num(record.size) ?? 0;
  const out: InboundAttachmentMetadata = {
    filename,
    contentType,
    size: Math.max(0, size),
    disposition: typeof record.disposition === "string" ? record.disposition : null,
    contentId: typeof record.contentId === "string" ? record.contentId : null,
    partPath: typeof record.partPath === "string" ? record.partPath : null,
  };
  return out;
}

function normalizeAttachments(value: unknown): InboundAttachmentMetadata[] {
  let parsed = parseJson(value);
  // Older stores double-encoded the attachments JSON column; accept both.
  if (typeof parsed === "string") parsed = parseJson(parsed);
  if (!Array.isArray(parsed)) return [];
  return parsed
    .map(normalizeAttachment)
    .filter((item): item is InboundAttachmentMetadata => item !== null);
}

function referenceHeader(references: OutboundMessage["references"]): string {
  if (references == null) return "";
  const list = normalizeReferences(references);
  return list.map((id) => `<${id}>`).join(" ");
}

function inboundRawHeaders(value: unknown): Record<string, string[]> {
  const record = asRecord(value);
  if (!record) return {};
  const out: Record<string, string[]> = {};
  for (const [name, values] of Object.entries(record)) {
    const key = name.trim().toLowerCase();
    if (key === "") continue;
    if (Array.isArray(values)) {
      out[key] = values.map((item) => str(item));
    } else if (typeof values === "string") {
      out[key] = [values];
    }
  }
  return out;
}

interface ResolvedAccount {
  id: number;
  address: string;
}

async function resolveAccount(
  driver: OpDriver,
  configured: string | number | null | undefined,
  requested: string | null | undefined,
  timeoutMs?: number,
): Promise<ResolvedAccount> {
  const wanted = requested ?? configured;
  const result = await driver("store.query", { store: "registry", query: "accounts" }, timeoutMs);
  const rows = asRows(result.rows);
  if (wanted === null || wanted === undefined || String(wanted).trim() === "") {
    if (rows.length === 1) {
      const row = rows[0]!;
      return { id: Number(row.id), address: str(row.address) };
    }
    throw new Error(
      rows.length === 0
        ? "sure-mail: no accounts configured"
        : "sure-mail: multiple accounts configured; pass accountId",
    );
  }
  const key = String(wanted).trim();
  const match = rows.find(
    (row) => str(row.id) === key || str(row.address).toLowerCase() === key.toLowerCase(),
  );
  if (!match) throw new Error(`sure-mail: unknown account '${key}'`);
  return { id: Number(match.id), address: str(match.address) };
}

function mapSummary(row: Row, accountId: string): InboundMessageSummary {
  const parsedHeaders = asRecord(parseJson(row.headers));
  const attachments = normalizeAttachments(row.attachments);
  const from = asAddressList(parsedHeaders?.from)[0] ?? null;
  const to = asAddressList(parsedHeaders?.to);
  const subject = str(row.subject ?? parsedHeaders?.subject);
  const internalDate = num(row.internaldate);
  const size = num(row.size);
  return {
    id: str(row.id),
    accountId: str(row.account_id) || accountId,
    folder: str(row.folder),
    uid: num(row.uid) ?? 0,
    uidvalidity: num(row.uidvalidity) ?? 0,
    threadId: str(row.thread_id),
    messageId: normalizeMessageId(row.rfc_message_id ?? parsedHeaders?.messageId),
    subject,
    from,
    to,
    date: parseDate(parsedHeaders?.date),
    internalDate,
    size,
    flags: normalizeFlags(row.flags),
    hasAttachments: attachments.length > 0,
    attachmentCount: attachments.length,
  };
}

function mapAttachmentsWithData(value: unknown): InboundAttachment[] {
  let list = parseJson(value);
  if (typeof list === "string") list = parseJson(list);
  if (!Array.isArray(list)) return [];
  const out: InboundAttachment[] = [];
  for (const entry of list) {
    const meta = normalizeAttachment(entry);
    const record = asRecord(entry);
    if (!meta || !record) continue;
    const dataB64 = str(record.dataB64);
    if (dataB64 === "") {
      throw new Error(`sure-mail: attachment '${meta.filename}' has no decoded payload`);
    }
    out.push({ ...meta, bytes: base64ToBytes(dataB64) });
  }
  return out;
}

/**
 * Build a `MailPort` over a sure-mail op driver. Hosts wire a MailCore driver
 * (`core.runOp`) or any equivalent `(kind, args, timeoutMs) => result`.
 */
export function createSureMailPort(
  driver: OpDriver,
  options: SureMailPortOptions = {},
): MailPort {
  const call: OpDriver = (kind, args, timeoutMs) =>
    driver(kind, args, timeoutMs ?? options.timeoutMs);

  async function readAttachments(
    messageId: string,
    accountId?: string | null,
  ): Promise<InboundAttachment[]> {
    const account = await resolveAccount(call, options.account, accountId, options.timeoutMs);
    const result = await call("store.query", {
      store: `account:${account.id}`,
      query: "message_by_id",
      args: { account: account.id, id: messageId },
    });
    const row = asRows(result.rows)[0];
    if (!row) return [];
    const raw = str(row.raw);
    if (raw === "") {
      throw new Error(`sure-mail: inbound message '${messageId}' has no locally stored raw payload`);
    }
    const parsed = await call("mime.parse", { rawB64: raw, attachmentData: true });
    return mapAttachmentsWithData(parsed.attachments);
  }

  return {
    async sendOutbound(message) {
      const account = await resolveAccount(call, options.account, message.accountId, options.timeoutMs);
      const spec: Record<string, unknown> = {
        from: message.from,
        to: message.to,
        cc: message.cc ?? [],
        bcc: message.bcc ?? [],
        subject: message.subject ?? "",
        text: message.text ?? "",
        html: message.html ?? "",
        attachments: (message.attachments ?? []).map((attachment) => ({
          filename: attachment.filename,
          contentType: attachment.contentType ?? "application/octet-stream",
          dataB64: bytesToBase64(attachment.bytes),
        })),
      };
      if (message.date != null && message.date !== "") spec.date = message.date;
      if (message.messageId != null && message.messageId !== "") spec.messageId = message.messageId;
      if (message.inReplyTo != null && message.inReplyTo !== "") spec.inReplyTo = message.inReplyTo;
      const refs = referenceHeader(message.references);
      if (refs !== "") spec.references = refs;

      const outcome = await sendComposed(call, { id: account.id, address: account.address }, spec);
      return {
        messageId: outcome.messageId,
        size: outcome.size,
        queueId: outcome.queueId ?? null,
        recipients: outcome.recipients.map((recipient) => ({
          address: recipient.address,
          code: recipient.code,
          accepted: recipient.accepted,
          detail: (recipient as { detail?: string }).detail ?? null,
        })),
        sentFolder: outcome.sentFolder,
        sentUid: outcome.sentUid,
        appended: outcome.appended,
        appendNote: outcome.appendNote,
        accountId: String(account.id),
      };
    },

    async listInbound(query = {}) {
      const account = await resolveAccount(call, options.account, query.accountId, options.timeoutMs);
      const args: Record<string, unknown> = {
        account: account.id,
        limit: query.limit ?? 100,
      };
      if (query.folder != null && query.folder !== "") args.folder = query.folder;
      if (query.since != null) args.since = query.since;
      if (query.before != null) args.before = query.before;
      if (query.unreadOnly) args.unread = true;
      if (query.hasAttachments) args.hasAttachments = true;
      const result = await call("store.query", {
        store: `account:${account.id}`,
        query: "inbound_messages",
        args,
      });
      return asRows(result.rows).map((row) => mapSummary(row, String(account.id)));
    },

    async getInbound(messageId, accountId) {
      const account = await resolveAccount(call, options.account, accountId, options.timeoutMs);
      const result = await call("store.query", {
        store: `account:${account.id}`,
        query: "message_by_id",
        args: { account: account.id, id: messageId },
      });
      const row = asRows(result.rows)[0];
      if (!row) return null;

      const raw = str(row.raw);
      let parsed: Row | null = null;
      if (raw !== "") {
        parsed = await call("mime.parse", { rawB64: raw, attachmentData: false });
      }
      const parsedHeaders = asRecord(parsed?.headers);
      const summary = mapSummary(row, String(account.id));
      const attachments = parsed
        ? normalizeAttachments(parsed.attachments)
        : normalizeAttachments(row.attachments);
      const from = parsed ? asAddressList(parsedHeaders?.from)[0] ?? summary.from : summary.from;
      const to = parsed ? asAddressList(parsedHeaders?.to) : summary.to;
      const cc = parsed ? asAddressList(parsedHeaders?.cc) : [];
      const headers = parsed ? inboundRawHeaders(parsed.rawHeaders) : {};
      const references = parsed
        ? normalizeReferences(parsedHeaders?.references ?? row.references_hdr)
        : normalizeReferences(row.references_hdr);
      return {
        ...summary,
        messageId: normalizeMessageId(parsedHeaders?.messageId ?? row.rfc_message_id) ?? summary.messageId,
        subject: str(row.subject ?? parsedHeaders?.subject, summary.subject),
        from,
        to,
        date: parseDate(parsedHeaders?.date) ?? summary.date,
        hasAttachments: attachments.length > 0,
        attachmentCount: attachments.length,
        inReplyTo: normalizeMessageId(parsedHeaders?.inReplyTo ?? row.in_reply_to),
        references,
        cc,
        headers,
        text: str(parsed ? parsed.bodyText : row.body_text) || null,
        html: str(parsed ? parsed.bodyHtml : row.body_html) || null,
        attachments,
        rawAvailable: raw !== "",
      };
    },

    async readInboundAttachments(messageId, accountId) {
      return readAttachments(messageId, accountId);
    },

    async readInboundAttachment(messageId, partPath, accountId) {
      const attachments = await readAttachments(messageId, accountId);
      if (attachments.length === 0) return null;
      if (partPath === undefined || partPath === null) {
        if (attachments.length === 1) return attachments[0]!;
        throw new Error(
          `sure-mail: inbound message '${messageId}' has ${attachments.length} attachments; pass partPath`,
        );
      }
      return attachments.find((attachment) => (attachment.partPath ?? "") === partPath) ?? null;
    },
  };
}
