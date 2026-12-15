// SPDX-License-Identifier: MIT
// Integration tests for the reference MailPort over the REAL core.wasm and
// Node host: outbound send through MockSMTP + MockIMAP, and read-only inbound
// attachment ingestion from the local store.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { MailCore } from "@shing.wong/sure-mail-host";
import { createSureMailPort } from "@shing.wong/sure-mail-flows";
import { MockIMAP, starttlsLoginScripts } from "../../host-node/test/mock-imap.mjs";
import { MockSMTP } from "../../host-node/test/mock-smtp.mjs";

const fixtures = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "host-node", "test", "fixtures");
const TLS_OPTS = {
  key: readFileSync(join(fixtures, "selfsigned.key")),
  cert: readFileSync(join(fixtures, "selfsigned.pem")),
};

async function boot(t) {
  const home = mkdtempSync(join(tmpdir(), "sure-mail-port-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const core = await MailCore.load({ dataDir: home, log: () => {}, net: { allowSelfSigned: true } });
  t.after(() => core.close());
  core.init({});
  await core.ensureSchema("registry");
  return { home, core };
}

function addAccount(core, imapPort, smtpPort) {
  const id = core.accountAdd({
    address: "me@example.com",
    host: "127.0.0.1",
    port: imapPort,
    tls: true,
    socket_type: "starttls",
    smtp_host: "127.0.0.1",
    smtp_port: smtpPort,
    smtp_socket_type: "starttls",
    user: "me@example.com",
    password: "hunter2",
  });
  assert.ok(id > 0);
  return id;
}

function coreDriver(core, recorded) {
  return async (kind, args, timeoutMs) => {
    if (recorded) recorded.push({ kind, args });
    return core.runOp(kind, args, timeoutMs);
  };
}

test("MailPort.sendOutbound sends through the real flow and files the Sent copy", async (t) => {
  const smtp = new MockSMTP({ starttls: TLS_OPTS });
  const smtpPort = await smtp.listen();
  t.after(() => smtp.close());
  smtp.scriptSuccessStartTls({ queueId: "PORT-Q1" });

  const imap = new MockIMAP({ starttls: TLS_OPTS });
  const imapPort = await imap.listen();
  t.after(() => imap.close());

  const { home, core } = await boot(t);
  const id = addAccount(core, imapPort, smtpPort);
  await core.flush();
  await core.ensureSchema(`account:${id}`);

  // folders connection, then append connection
  starttlsLoginScripts(imap);
  imap.script(
    /LIST/,
    '* LIST (\\HasNoChildren) "/" "INBOX"\r\n* LIST (\\HasNoChildren \\Sent) "/" "Sent"\r\n{tag} OK LIST done\r\n',
  );
  starttlsLoginScripts(imap);
  imap.script(/APPEND "Sent"/, "{tag} OK [APPENDUID 900 55] done\r\n");

  const port = createSureMailPort(coreDriver(core, null), { account: id });
  const attachment = Buffer.from("invoice body");
  const result = await port.sendOutbound({
    from: { name: "Me", address: "me@example.com" },
    to: [{ address: "vendor@example.com" }],
    subject: "Invoice INV-7",
    text: "Please pay the attached invoice.",
    attachments: [{ filename: "invoice.txt", contentType: "text/plain", bytes: attachment }],
  });

  assert.equal(result.accountId, String(id));
  assert.equal(result.queueId, "PORT-Q1");
  assert.equal(result.appended, true);
  assert.equal(result.sentFolder, "Sent");
  assert.equal(result.sentUid, 55);
  assert.equal(result.recipients[0].accepted, true);

  await new Promise((resolve) => setTimeout(resolve, 150));
  const payload = smtp.messages[0];
  assert.ok(payload, "SMTP received the message");
  assert.match(payload, /Subject: Invoice INV-7/);
  assert.match(payload, /Content-Disposition: attachment; filename="invoice\.txt"/);
  assert.match(payload, new RegExp(attachment.toString("base64").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.match(payload, /Please pay the attached invoice\./);

  const db = new DatabaseSync(join(home, "accounts", String(id), "mail.sqlite"));
  const audit = db.prepare("SELECT * FROM sent_messages").get();
  assert.ok(audit);
  assert.equal(audit.appended, 1);
  assert.equal(audit.sent_folder, "Sent");
  assert.equal(audit.sent_uid, 55);
  assert.equal(audit.subject, "Invoice INV-7");
  db.close();
});

const PDF_BYTES = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37, 0x00, 0xff, 0x10]);
const INBOUND_RAW = [
  "From: Alice <alice@example.com>",
  "To: me@example.com",
  "Subject: Receipt October",
  "Date: Thu, 16 Oct 2026 12:00:00 +0000",
  "Message-ID: <receipt-oct@example.com>",
  "X-Provenance: ledger-sync",
  'Content-Type: multipart/mixed; boundary="B"',
  "",
  "--B",
  "Content-Type: text/plain; charset=utf-8",
  "",
  "Receipt is attached.",
  "--B",
  "Content-Type: application/pdf",
  'Content-Disposition: attachment; filename="receipt-oct.pdf"',
  "Content-ID: <receipt-part@example.com>",
  "Content-Transfer-Encoding: base64",
  "",
  PDF_BYTES.toString("base64"),
  "--B--",
  "",
].join("\r\n");

test("MailPort inbound ingestion reads attachments with provenance and never mutates the mailbox", async (t) => {
  const { home, core } = await boot(t);
  const id = core.accountAdd({
    address: "me@example.com",
    host: "imap.example.com",
    port: 993,
    tls: true,
    user: "me@example.com",
    password: "hunter2",
  });
  assert.ok(id > 0);
  await core.flush();
  await core.ensureSchema(`account:${id}`);

  const ingested = await core.runOp("message.ingest", {
    account: id,
    folder: "INBOX",
    uid: 7,
    uidvalidity: 42,
    rawB64: Buffer.from(INBOUND_RAW, "latin1").toString("base64"),
    internaldate: Date.UTC(2026, 9, 16, 12, 0, 0),
  });
  assert.equal(ingested.stored, true);

  const recorded = [];
  const port = createSureMailPort(coreDriver(core, recorded));

  const list = await port.listInbound({ hasAttachments: true });
  assert.equal(list.length, 1);
  const summary = list[0];
  assert.equal(summary.accountId, String(id));
  assert.equal(summary.folder, "INBOX");
  assert.equal(summary.uid, 7);
  assert.equal(summary.messageId, "receipt-oct@example.com");
  assert.equal(summary.subject, "Receipt October");
  assert.deepEqual(summary.from, { name: "Alice", address: "alice@example.com" });
  assert.equal(summary.hasAttachments, true);
  assert.equal(summary.attachmentCount, 1);
  assert.deepEqual(summary.flags, []);

  const full = await port.getInbound(summary.id);
  assert.ok(full);
  assert.equal(full.id, summary.id);
  assert.equal(full.threadId, `${id}:receipt-oct@example.com`);
  assert.match(full.text ?? "", /Receipt is attached\./);
  assert.deepEqual(full.headers["x-provenance"], ["ledger-sync"]);
  assert.deepEqual(full.headers["message-id"], ["<receipt-oct@example.com>"]);
  assert.equal(full.attachments.length, 1);
  assert.equal(full.attachments[0].filename, "receipt-oct.pdf");
  assert.equal(full.attachments[0].contentType, "application/pdf");
  assert.equal(full.attachments[0].size, PDF_BYTES.length);
  assert.equal(full.attachments[0].disposition, "attachment");
  assert.equal(full.attachments[0].contentId, "<receipt-part@example.com>");
  assert.equal(full.attachments[0].partPath, "1");

  const one = await port.readInboundAttachment(summary.id, "1");
  assert.ok(one);
  assert.deepEqual(Buffer.from(one.bytes), PDF_BYTES);
  const auto = await port.readInboundAttachment(summary.id);
  assert.deepEqual(Buffer.from(auto.bytes), PDF_BYTES);
  const all = await port.readInboundAttachments(summary.id);
  assert.equal(all.length, 1);
  assert.deepEqual(Buffer.from(all[0].bytes), PDF_BYTES);
  assert.equal(await port.readInboundAttachment(summary.id, "0"), null);

  // Read-only proof: only store.query(accounts/inbound_messages/message_by_id)
  // and the pure mime.parse op ran, and the stored flags/raw stayed untouched.
  assert.ok(recorded.length > 0);
  assert.ok(
    recorded.every(
      (call) =>
        call.kind === "mime.parse" ||
        (call.kind === "store.query" &&
          ["accounts", "inbound_messages", "message_by_id"].includes(String(call.args.query))),
    ),
    `unexpected inbound ops: ${JSON.stringify(recorded)}`,
  );

  const db = new DatabaseSync(join(home, "accounts", String(id), "mail.sqlite"));
  const stored = db.prepare("SELECT flags, raw FROM message_locations l JOIN messages m ON m.id = l.message_id WHERE l.uid = 7").get();
  assert.equal(stored.flags, "[]", "inbound reads never mark the message seen");
  assert.ok(stored.raw, "raw payload remains available");
  db.close();
});
