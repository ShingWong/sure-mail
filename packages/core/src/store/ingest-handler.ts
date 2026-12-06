// `message.ingest` (D25, M6 embedded-core spine): store one raw RFC 5322
// message as a normal `messages` row with no network involved. It is the
// plugin's path from `messages.getRaw` -> core parse -> core-owned SQL, so
// an embedded sure-mail store is structurally identical to an IMAP-synced
// one (same schema version, same search triggers, same retention columns).
//
// Args:
//   { store?, account?, folder, uid, rawB64, flags?, internaldate?, size?, seen? }
// `store` defaults to `account:<account>` (account must be >= 1 then).
// `internaldate` is epoch milliseconds, like every other internaldate.

import { Json, KIND_ARR, KIND_NULL, KIND_STR } from "../json/value.ts";
import { b64Decode, b64Encode } from "../encoding/base64.ts";
import { latin1 } from "../imap/reader.ts";
import { Op, OpFactory, OpHandler, Runtime } from "../runtime/ops.ts";
import { ERR_INVALID_ARG } from "../runtime/errors.ts";
import { parseMessage, firstAddress, addressList } from "../mime/parse.ts";
import { stringifyJson } from "../json/stringify.ts";
import { contentHash } from "./retention.ts";
import { emitMessageUpsert, messageStoreName } from "./message-row.ts";

function flagsFrom(args: Json): Json {
  const input = args.get("flags");
  if (input == null || input.kind != KIND_ARR) return Json.emptyArr();
  const out = Json.emptyArr();
  for (let i = 0; i < input.length; i++) {
    const flag = input.at(i)!;
    if (flag.kind == KIND_STR) out.push(flag);
  }
  return out;
}

function hasSeen(flags: Json): bool {
  for (let i = 0; i < flags.length; i++) {
    const flag = flags.at(i)!;
    if (flag.kind == KIND_STR && flag.strVal == "\\Seen") return true;
  }
  return false;
}

class IngestHandler implements OpHandler {
  runtime: Runtime;
  store: string;
  account: i32;
  folder: string;
  uid: i32;
  size: i32;
  subject: string;
  messageId: string;
  threadKey: string;
  hash: string;
  pending: i32;

  constructor(
    runtime: Runtime,
    op: Op,
    store: string,
    account: i32,
    folder: string,
    uid: i32,
    size: i32,
    subject: string,
    messageId: string,
    threadKey: string,
    hash: string,
    pending: i32,
  ) {
    this.runtime = runtime;
    this.store = store;
    this.account = account;
    this.folder = folder;
    this.uid = uid;
    this.size = size;
    this.subject = subject;
    this.messageId = messageId;
    this.threadKey = threadKey;
    this.hash = hash;
    this.pending = pending;
  }

  onFeed(op: Op, kind: string, data: Json): i32 {
    if (kind != "store.result") return 0;
    const err = data.get("error");
    if (err != null && err.kind != KIND_NULL) {
      op.fail(err.getInt("code", -5), err.getString("where", "store"), err.getString("detail", "store error"));
      return 0;
    }
    this.pending--;
    if (this.pending > 0) return 0;
    const out = Json.emptyObj();
    out.setStr("store", this.store);
    out.setInt("account", <i64>this.account);
    out.setStr("folder", this.folder);
    out.setInt("uid", <i64>this.uid);
    out.setInt("size", <i64>this.size);
    out.setStr("subject", this.subject);
    out.setStr("messageId", this.messageId);
    out.setStr("threadKey", this.threadKey);
    out.setStr("contentHash", this.hash);
    out.setBool("stored", true);
    op.complete(out);
    return 0;
  }

  onCancel(_op: Op): void {}
}

/** `message.ingest` factory. Invalid args fail at op_start with -1. */
export class MessageIngestFactory implements OpFactory {
  runtime: Runtime;

  constructor(runtime: Runtime) {
    this.runtime = runtime;
  }

  create(args: Json, op: Op): OpHandler | null {
    const encoded = args.getString("rawB64", "");
    const folder = args.getString("folder", "");
    const uid = <i32>args.getNum("uid", -1);
    const account = <i32>args.getNum("account", 0);
    const storeArg = args.getString("store", "");
    if (encoded.length == 0 || folder.length == 0 || uid < 1) return null;

    let store = storeArg;
    if (store.length == 0) {
      if (account < 1) return null;
      store = messageStoreName(account);
    }

    const rawBytes = b64Decode(encoded);
    if (rawBytes == null) return null;
    const raw = latin1(rawBytes);
    const msg = parseMessage(raw);

    const flags = flagsFrom(args);
    if (args.getBool("seen", false) && !hasSeen(flags)) flags.push(Json.ofStr("\\Seen"));

    const internaldateArg = args.getNum("internaldate", NaN);
    const internaldate = isNaN(internaldateArg) ? Json.nil() : Json.ofInt(<i64>internaldateArg);
    const uidvalidity = <i32>args.getNum("uidvalidity", 0);
    const sizeArg = <i32>args.getNum("size", -1);
    const size = sizeArg >= 0 ? sizeArg : rawBytes.length;

    const subject = msg.headers.getOr("subject", "");
    const fromaddr = firstAddress(msg.headersJson.get("from") != null ? msg.headersJson.get("from")! : Json.emptyArr());
    const toaddr = addressList(msg.headersJson.get("to") != null ? msg.headersJson.get("to")! : Json.emptyArr());
    const messageId = msg.headersJson.getString("messageId", "").trim().toLowerCase();
    const hash = contentHash(raw);

    const emitted = emitMessageUpsert(
      this.runtime,
      op,
      store,
      account,
      folder,
      uid,
      uidvalidity,
      flags,
      internaldate,
      size,
      msg.headersJson,
      subject,
      fromaddr,
      toaddr,
      msg.threadKey,
      Json.ofStr(msg.bodyText),
      Json.ofStr(msg.bodyHtml),
      Json.ofStr(stringifyJson(msg.attachments)),
      Json.ofStr(b64Encode(rawBytes)),
      messageId,
      hash,
      "ingest",
    );

    return new IngestHandler(
      this.runtime,
      op,
      store,
      account,
      folder,
      uid,
      size,
      subject,
      messageId,
      msg.threadKey,
      hash,
      emitted,
    );
  }
}
