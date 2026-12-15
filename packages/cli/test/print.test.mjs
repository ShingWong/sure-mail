// Print surface: one stored message becomes a point-accurate print document via
// sure-document. Unit test covers the layout join; the CLI test proves the real
// command reads the local store and writes HTML without a network round trip.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { MailCore, dataPaths, storePath } from "@shing.wong/sure-mail-host";
import { renderMailPrint, mailPrintParams } from "../src/print.ts";

const cliPath = new URL("../src/sure-mail.ts", import.meta.url).pathname;

test("mailPrintParams maps a store row to the layout's parameters", () => {
  const params = mailPrintParams({
    uid: 7, folder: "INBOX", subject: "Invoice", fromaddr: "sender@example.com",
    toaddr: "me@example.com", internaldate: Date.UTC(2031, 3, 15), size: 42,
    bodyText: "Hello print", bodyHtml: "", attachments: [{}],
  });
  assert.equal(params.Subject, "Invoice");
  assert.equal(params.From, "sender@example.com");
  assert.match(params.Date, /^2031-04-15 /);
  assert.match(params.Context, /INBOX #7 · 42 bytes · 1 attachment/);
});

test("renderMailPrint emits a printable sheet with the message content", () => {
  const html = renderMailPrint({
    uid: 7, folder: "INBOX", subject: "Invoice", fromaddr: "sender@example.com",
    toaddr: "me@example.com", internaldate: Date.UTC(2031, 3, 15), size: 42,
    bodyText: "Hello print", bodyHtml: "", attachments: [],
  });
  assert.match(html, /@page/);
  assert.match(html, /sure-document__sheet/);
  for (const text of ["Invoice", "sender@example.com", "me@example.com", "Hello print"]) {
    assert.ok(html.includes(text), `missing ${text}`);
  }
});

test("sure-mail print reads the local store and writes an HTML file", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "sure-mail-print-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const env = { ...process.env, SURE_MAIL_HOME: home };
  const added = spawnSync(process.execPath, [cliPath, "account", "add", "me@example.com",
    "--host", "imap.example.com", "--smtp-host", "smtp.example.com",
    "--user", "me@example.com", "--password-stdin"], {
    input: "not-a-real-password\n", encoding: "utf8", env,
  });
  assert.equal(added.status, 0, added.stderr);

  // Bootstrap the account store with the real core, then seed one message row.
  const core = await MailCore.load({ dataDir: home, log: () => {} });
  core.init({});
  await core.ensureSchema("account:1");
  core.close();
  const db = new DatabaseSync(storePath(dataPaths(home), "account:1"));
  db.prepare(
    "INSERT INTO folders (id, account_id, path, name) VALUES ('1:INBOX','1','INBOX','INBOX')",
  ).run();
  db.prepare(
    `INSERT INTO messages (id, account_id, thread_id, message_id, content_hash, identity_kind,
      headers, subject, fromaddr, toaddr, body_text, body_html, attachments, raw, created_at)
     VALUES ('1:print@example.com','1','1:print@example.com','print@example.com','abc','message-id',
      '{}','Invoice','sender@example.com','me@example.com',
      'Hello from the store','','[]','raw',?)`,
  ).run(Date.UTC(2031, 3, 15));
  db.prepare(
    `INSERT INTO message_locations (id, message_id, account_id, folder_id, uid, uidvalidity,
      internaldate, size, flags, durability, payload_level, source)
     VALUES ('1:INBOX:1:7','1:print@example.com','1','1:INBOX',7,1,?,90,'[]','server',3,'imap')`,
  ).run(Date.UTC(2031, 3, 15));
  db.close();

  const out = join(home, "print.html");
  const printed = spawnSync(process.execPath, [cliPath, "print", "INBOX", "7", "--account", "1", "--out", out], {
    encoding: "utf8", env,
  });
  assert.equal(printed.status, 0, printed.stderr);
  const html = readFileSync(out, "utf8");
  assert.match(html, /@page/);
  assert.ok(html.includes("Hello from the store"), "print must use the stored body");
  assert.ok(html.includes("sender@example.com"));
});
