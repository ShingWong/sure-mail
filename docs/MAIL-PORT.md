# Programmatic mail port (`MailPort`)

<!-- SPDX-License-Identifier: MIT -->

`sure-mail` is the reference host adapter for the MIT
`@shing.wong/sure-mail-model` `MailPort` contract (`MAIL_PORT_CONTRACT =
"mail-port.v1"`, model 0.2.0). Consumers such as an accounting host use it to
send outbound mail and ingest inbound attachments without duplicating IMAP,
SMTP or MIME logic.

## Contract

```ts
interface MailPort {
  sendOutbound(message: OutboundMessage): Promise<OutboundSendResult>;
  listInbound(query?: InboundQuery): Promise<InboundMessageSummary[]>;
  getInbound(messageId: string, accountId?: string | null): Promise<InboundMessage | null>;
  readInboundAttachment(messageId: string, partPath?: string | null, accountId?: string | null): Promise<InboundAttachment | null>;
  readInboundAttachments(messageId: string, accountId?: string | null): Promise<InboundAttachment[]>;
}
```

- **Outbound**: `OutboundMessage` carries addresses, subject, text/HTML and
  attachments as decoded `Uint8Array` bytes. The adapter runs the shared send
  flow (`mime.build` → `smtp.send` → Sent detection/`imap.append` →
  `sent_messages` audit) and returns the server receipt, including whether the
  Sent copy was appended.
- **Inbound (read-only)**: `listInbound` and `getInbound` query the local
  account store through core-owned named queries (`inbound_messages`,
  `message_by_id`); `readInboundAttachment` / `readInboundAttachments` decode
  bytes through the pure `mime.parse` op with `attachmentData: true`. No host
  MIME parser or SQL exists here. Inbound methods never write flags, mark mail
  read, move/delete messages or touch the network.

## Host wiring

```ts
import { MailCore } from "@shing.wong/sure-mail-host";
import { createSureMailPort } from "@shing.wong/sure-mail-flows";

const core = await MailCore.load({ dataDir: "/path/to/mail-data" });
core.init({});
await core.ensureSchema("registry");
// load persisted accounts, then init({ accounts: rows }) as in the CLI boot

const port = createSureMailPort(
  (kind, args, timeoutMs) => core.runOp(kind, args, timeoutMs),
  { account: 1 }, // optional default account (id or address)
);

const receipt = await port.sendOutbound({
  from: { name: "Accounts", address: "me@example.com" },
  to: [{ address: "vendor@example.com" }],
  subject: "Invoice INV-1042",
  text: "Please find the invoice attached.",
  attachments: [{ filename: "INV-1042.pdf", contentType: "application/pdf", bytes }],
});

const inbound = await port.listInbound({ hasAttachments: true, limit: 20 });
const message = inbound[0] ? await port.getInbound(inbound[0].id) : null;
const attachment = message
  ? await port.readInboundAttachment(message.id, message.attachments[0]?.partPath ?? null)
  : null;
```

`createSureMailPort` is driver-shaped like `sendComposed`, so it also works
over any host exposing the same op driver. `MailCore.runOp` starts an op,
drives the reactor to completion and throws with the core error detail when an
op fails. The adapter is zero-import beyond the send flow; its TypeScript types
mirror the model's `MailPort` structurally, so a host can assign the returned
adapter to the contract type.

## Core support added in 0.3.0

- `mime.parse` accepts `attachmentData: true` and returns each attachment's
  decoded `dataB64`; it also reports `partPath`, `disposition` and `contentId`
  metadata and a lowercased `rawHeaders` provenance map.
- Named queries `inbound_messages` (account/folder/date/unread/attachment
  filters) and `message_by_id` (full row by canonical stored id) expose the
  read-only local-store surface.
- Stored `messages.attachments` is written as a JSON array (not double-encoded)
  for both IMAP sync/fetch and `message.ingest`; the adapter still accepts the
  legacy double-encoded shape.

## Tests

- `packages/flows/test/mail-port.test.mjs` — unit tests over a scripted driver.
- `packages/cli/test/mail-port.test.mjs` — integration over the real
  `core.wasm` + Node host with MockSMTP/MockIMAP (outbound send) and
  `message.ingest` (read-only attachment ingestion + no flag mutation).
- `packages/core/test/mime-parse.test.mjs` — raw provenance headers and opt-in
  attachment bytes.
