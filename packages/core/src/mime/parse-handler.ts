// mime.parse op (D21, M6 spine): pure — {rawB64} -> parsed message, no effects.
// The parser is the same one imap.fetch uses, exposed as a public op so a host
// can parse a raw message from disk or from a plugin without a network round
// trip. Completion happens inline like mime.build.

import { Json } from "../json/value.ts";
import { b64Decode } from "../encoding/base64.ts";
import { latin1 } from "../imap/reader.ts";
import { Op, OpFactory, OpHandler, Runtime } from "../runtime/ops.ts";
import { parseMessage } from "./parse.ts";

class NoopHandler implements OpHandler {
  onFeed(_op: Op, _kind: string, _data: Json): i32 {
    return 0;
  }
  onCancel(_op: Op): void {}
}

export class MimeParseFactory implements OpFactory {
  runtime: Runtime;

  constructor(runtime: Runtime) {
    this.runtime = runtime;
  }

  create(args: Json, op: Op): OpHandler | null {
    const encoded = args.getString("rawB64", "");
    if (encoded.length == 0) return null;
    const raw = b64Decode(encoded);
    if (raw == null) return null;
    const includeAttachmentData = args.getBool("attachmentData", false);
    const msg = parseMessage(latin1(raw), includeAttachmentData);

    const out = Json.emptyObj();
    out.setInt("size", <i64>raw.length);
    out.setStr("rawB64", encoded);
    out.set("headers", msg.headersJson);
    out.set("rawHeaders", msg.rawHeaders);
    out.set("structure", msg.structure);
    out.setStr("bodyText", msg.bodyText);
    out.setStr("bodyHtml", msg.bodyHtml);
    out.set("attachments", msg.attachments);
    out.setStr("threadKey", msg.threadKey);
    out.setStr("messageId", msg.headersJson.getString("messageId", ""));
    op.complete(out);
    return new NoopHandler();
  }
}
