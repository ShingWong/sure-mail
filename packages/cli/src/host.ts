// Native-messaging host for Thunderbird (D22 / M6): length-prefixed JSON
// frames on stdin/stdout, driving the same MailCore reactor as the CLI.
//
// The bridge is deliberately narrow — autoconfig, headless mirroring and the
// pure parse op. Mail logic stays in core.wasm; this file only moves frames.
// Nothing is ever written to stdout except responses: Thunderbird parses it.

import { MailCore } from "@shing.wong/sure-mail-host";

const MAX_FRAME = 8 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 30_000;

/** Ops the plugin may request. Anything else fails closed with -6. */
export const BRIDGE_OPS = new Set([
  "echo",
  "account.autodiscover",
  "mime.parse",
  "imap.folders",
  "imap.sync",
  "imap.fetch",
  "store.query",
]);

export interface BridgeRequest {
  id?: string | number;
  kind?: string;
  args?: Record<string, unknown>;
  timeoutMs?: number;
}

function writeFrame(value: unknown): void {
  const body = Buffer.from(JSON.stringify(value), "utf8");
  const head = Buffer.alloc(4);
  head.writeUInt32LE(body.length, 0);
  process.stdout.write(Buffer.concat([head, body]));
}

async function handle(core: MailCore, request: BridgeRequest): Promise<void> {
  const id = request.id ?? null;
  if (request.kind === "ping") {
    writeFrame({ id, state: "done", result: { pong: true } });
    return;
  }
  if (typeof request.kind !== "string" || !BRIDGE_OPS.has(request.kind)) {
    writeFrame({ id, state: "error", error: { code: -6, where: "bridge", detail: "unsupported op kind" } });
    return;
  }
  const opId = core.startOp(request.kind, request.args ?? {});
  if (opId < 0) {
    writeFrame({ id, state: "error", error: { code: opId, where: "op_start", detail: "op rejected" } });
    return;
  }
  const status = await core.drive(opId, {
    timeoutMs: typeof request.timeoutMs === "number" ? request.timeoutMs : DEFAULT_TIMEOUT_MS,
  });
  writeFrame({ id, state: status.state, result: status.result, error: status.error });
}

/** Run until stdin closes. Never called from a host that needs stdout for text. */
export async function runNativeHost(): Promise<void> {
  const core = await MailCore.load({
    log: (level: string, msg: string) => {
      if (level !== "debug") process.stderr.write(`[${level}] ${msg}\n`);
    },
  });
  core.init({});

  let buffer = Buffer.alloc(0);
  let chain: Promise<void> = Promise.resolve();
  const fail = (error: unknown, id: unknown = null) => {
    const message = error instanceof Error ? error.message : String(error);
    writeFrame({ id, state: "error", error: { code: -5, where: "bridge", detail: message } });
  };

  process.stdin.on("data", (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk]);
    for (;;) {
      if (buffer.length < 4) return;
      const length = buffer.readUInt32LE(0);
      if (length > MAX_FRAME) {
        writeFrame({ id: null, state: "error", error: { code: -1, where: "frame", detail: "frame too large" } });
        process.stdin.destroy();
        return;
      }
      if (buffer.length < 4 + length) return;
      const body = buffer.subarray(4, 4 + length);
      buffer = buffer.subarray(4 + length);
      let request: BridgeRequest;
      try {
        request = JSON.parse(body.toString("utf8")) as BridgeRequest;
      } catch {
        writeFrame({ id: null, state: "error", error: { code: -1, where: "frame", detail: "invalid JSON" } });
        continue;
      }
      const id = request?.id ?? null;
      chain = chain.then(() => handle(core, request)).catch((error) => fail(error, id));
    }
  });
  await new Promise<void>((resolve) => process.stdin.on("end", () => chain.then(resolve)));
}
