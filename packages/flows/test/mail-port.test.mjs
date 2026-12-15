// SPDX-License-Identifier: MIT
// Unit tests for the reference MailPort adapter: driver-shaped, no wasm.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createSureMailPort } from "../src/index.ts";

function scripted(handlers = {}) {
  const calls = [];
  const driver = async (kind, args, timeoutMs) => {
    calls.push({ kind, args, timeoutMs });
    const handler = handlers[kind];
    if (handler) return handler(args);
    return {};
  };
  return { driver, calls };
}

const ACCOUNT_ROW = { id: 1, address: "me@example.com" };

test("sendOutbound resolves the account, maps bytes to MIME base64 and returns the send receipt", async () => {
  const { driver, calls } = scripted({
    "store.query": (args) => {
      if (args.query === "accounts") return { rows: [ACCOUNT_ROW] };
      return { changes: 1 };
    },
    "mime.build": (args) => {
      const attachment = args.message.attachments[0];
      assert.equal(attachment.filename, "invoice.pdf");
      assert.equal(attachment.contentType, "application/pdf");
      assert.equal(attachment.dataB64, Buffer.from("%PDF-fake").toString("base64"));
      assert.equal(args.message.references, "<root@example.com>");
      return { rawB64: "cmF3", messageId: "<built@example.com>" };
    },
    "smtp.send": () => ({
      messageId: "<sent@example.com>",
      size: 321,
      queueId: "Q7",
      recipients: [{ address: "vendor@example.com", code: 250, accepted: true }],
    }),
    "imap.folders": () => ({
      folders: [{ path: "Sent", flags: ["\\Sent"], delimiter: "/" }],
    }),
    "imap.append": () => ({ uid: 77 }),
  });

  const port = createSureMailPort(driver);
  const result = await port.sendOutbound({
    from: { name: "Me", address: "me@example.com" },
    to: [{ address: "vendor@example.com" }],
    subject: "Invoice INV-1",
    text: "Please pay",
    references: ["<root@example.com>"],
    attachments: [
      {
        filename: "invoice.pdf",
        contentType: "application/pdf",
        bytes: Buffer.from("%PDF-fake"),
      },
    ],
  });

  assert.equal(result.accountId, "1");
  assert.equal(result.messageId, "<sent@example.com>");
  assert.equal(result.size, 321);
  assert.equal(result.queueId, "Q7");
  assert.equal(result.appended, true);
  assert.equal(result.sentFolder, "Sent");
  assert.equal(result.sentUid, 77);
  assert.deepEqual(
    calls.map((call) => call.kind),
    ["store.query", "mime.build", "smtp.send", "imap.folders", "imap.append", "store.query"],
  );
  const audit = calls[calls.length - 1];
  assert.equal(audit.args.query, "sent_audit");
  assert.equal(audit.args.args.subject, "Invoice INV-1");
});

test("sendOutbound requires an explicit account when several are configured", async () => {
  const { driver } = scripted({
    "store.query": () => ({
      rows: [
        { id: 1, address: "one@example.com" },
        { id: 2, address: "two@example.com" },
      ],
    }),
  });
  const port = createSureMailPort(driver);
  await assert.rejects(
    port.sendOutbound({
      from: { address: "one@example.com" },
      to: [{ address: "you@example.com" }],
      text: "hi",
    }),
    /multiple accounts/,
  );
});

const ATTACHMENT_BYTES = Uint8Array.from([0x25, 0x50, 0x44, 0x46, 0x00, 0xff]);
const PARSED = {
  headers: {
    subject: "Receipt",
    from: [{ name: "Alice", address: "alice@example.com" }],
    to: [{ name: null, address: "me@example.com" }],
    cc: [],
    date: "Thu, 16 Oct 2026 12:00:00 +0000",
    messageId: "<receipt-1@example.com>",
    inReplyTo: "",
    references: "",
  },
  rawHeaders: {
    "from": ["Alice <alice@example.com>"],
    "to": ["me@example.com"],
    "subject": ["Receipt"],
    "x-provenance": ["ledger", "second"],
  },
  bodyText: "see attached",
  bodyHtml: "",
  attachments: [
    {
      filename: "receipt.pdf",
      contentType: "application/pdf",
      size: ATTACHMENT_BYTES.length,
      disposition: "attachment",
      contentId: "<part-1@example.com>",
      partPath: "1",
      dataB64: Buffer.from(ATTACHMENT_BYTES).toString("base64"),
    },
  ],
};

function inboundHandlers() {
  const row = {
    id: "1:receipt-1@example.com",
    account_id: "1",
    folder: "INBOX",
    uid: 7,
    uidvalidity: 42,
    internaldate: 1700000000000,
    size: 500,
    flags: "[]",
    thread_id: "1:receipt-1@example.com",
    rfc_message_id: "receipt-1@example.com",
    in_reply_to: null,
    references_hdr: null,
    headers: JSON.stringify(PARSED.headers),
    subject: "Receipt",
    fromaddr: "Alice",
    toaddr: "me@example.com",
    ccaddr: "",
    attachments: JSON.stringify([PARSED.attachments[0]]),
    raw: Buffer.from("raw message", "latin1").toString("base64"),
    created_at: 1700000000000,
  };
  return {
    row,
    handlers: {
      "store.query": (args) => {
        if (args.query === "accounts") return { rows: [ACCOUNT_ROW] };
        if (args.query === "inbound_messages") return { rows: [row] };
        if (args.query === "message_by_id") return { rows: args.args.id === row.id ? [row] : [] };
        return { rows: [] };
      },
      "mime.parse": (args) => {
        if (args.attachmentData === true) return { ...PARSED };
        const { attachments, ...meta } = PARSED;
        return { ...meta, attachments: attachments.map(({ dataB64, ...rest }) => rest) };
      },
    },
  };
}

test("listInbound and getInbound return canonical read-only inbound metadata and provenance", async () => {
  const { row, handlers } = inboundHandlers();
  const { driver, calls } = scripted(handlers);
  const port = createSureMailPort(driver);

  const list = await port.listInbound({ hasAttachments: true, folder: "INBOX" });
  assert.equal(list.length, 1);
  const summary = list[0];
  assert.equal(summary.id, row.id);
  assert.equal(summary.folder, "INBOX");
  assert.equal(summary.uid, 7);
  assert.equal(summary.uidvalidity, 42);
  assert.equal(summary.messageId, "receipt-1@example.com");
  assert.deepEqual(summary.from, { name: "Alice", address: "alice@example.com" });
  assert.equal(summary.hasAttachments, true);
  assert.equal(summary.attachmentCount, 1);
  assert.equal(summary.date, Date.parse("Thu, 16 Oct 2026 12:00:00 +0000"));

  const full = await port.getInbound(row.id);
  assert.ok(full);
  assert.equal(full.subject, "Receipt");
  assert.equal(full.text, "see attached");
  assert.deepEqual(full.headers["x-provenance"], ["ledger", "second"]);
  assert.equal(full.rawAvailable, true);
  assert.equal(full.attachments[0].filename, "receipt.pdf");
  assert.equal(full.attachments[0].partPath, "1");
  assert.equal(full.attachments[0].disposition, "attachment");
  assert.equal(full.attachments[0].contentId, "<part-1@example.com>");

  assert.equal(await port.getInbound("missing"), null);
  assert.ok(calls.every((call) => call.kind === "store.query" || call.kind === "mime.parse"));
  assert.ok(
    calls.every(
      (call) =>
        call.kind === "mime.parse" ||
        (call.kind === "store.query" &&
          ["accounts", "inbound_messages", "message_by_id"].includes(call.args.query)),
    ),
    "inbound discovery only reads",
  );
});

test("readInboundAttachment decodes by partPath and readInboundAttachments returns all bytes", async () => {
  const { row, handlers } = inboundHandlers();
  const { driver } = scripted(handlers);
  const port = createSureMailPort(driver);

  const byPath = await port.readInboundAttachment(row.id, "1");
  assert.ok(byPath);
  assert.deepEqual([...byPath.bytes], [...ATTACHMENT_BYTES]);
  assert.equal(byPath.filename, "receipt.pdf");

  const single = await port.readInboundAttachment(row.id);
  assert.deepEqual([...single.bytes], [...ATTACHMENT_BYTES]);

  assert.equal(await port.readInboundAttachment(row.id, "0"), null);
  assert.equal(await port.readInboundAttachment("missing", "1"), null);

  const all = await port.readInboundAttachments(row.id);
  assert.equal(all.length, 1);
  assert.deepEqual([...all[0].bytes], [...ATTACHMENT_BYTES]);
});

test("readInboundAttachment refuses an ambiguous attachment read", async () => {
  const { row, handlers } = inboundHandlers();
  const second = {
    ...PARSED.attachments[0],
    filename: "second.pdf",
    partPath: "2",
  };
  const baseParse = handlers["mime.parse"];
  handlers["mime.parse"] = (args) => {
    const result = baseParse(args);
    if (args.attachmentData === true) {
      result.attachments = [...result.attachments, second];
    }
    return result;
  };
  const { driver } = scripted(handlers);
  const port = createSureMailPort(driver);
  await assert.rejects(
    port.readInboundAttachment(row.id),
    /has 2 attachments; pass partPath/,
  );
  const picked = await port.readInboundAttachment(row.id, "2");
  assert.equal(picked.filename, "second.pdf");
});
