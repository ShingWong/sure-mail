// Embedded-core spine (D25 / M6): the core in-process with a local store and
// no network ports. This is what a Thunderbird background page loads — the
// plugin gives it raw messages from `messages.getRaw`, and the core parses and
// writes the same messages row an IMAP sync would. Autoconfig/mirroring stay
// on the optional native bridge (D22); absence of the bridge degrades to this
// spine, never to an empty UI.
//
//   const spine = await createSpine({ wasm: fetch(new URL("core.wasm", import.meta.url)) })
//   await spine.ingest({ account: 1, folder: "INBOX", uid: 10, rawB64 })
//   const { rows } = await spine.query("account:1", "messages", { account: 1, folder: "INBOX" })

import { MailHost, type MailHostOptions } from "./core.ts";
import { StoreWorkerClient, type StoreClient, type StoreClientEndpoint } from "./store/client.ts";
import type { StoreReply, StoreRequest } from "./store/protocol.ts";

export interface SpineIngestInput {
  /** Account row id (> 0) when `store` is omitted. */
  account?: number;
  /** Explicit store name; defaults to `account:<account>`. */
  store?: string;
  folder: string;
  uid: number;
  rawB64: string;
  flags?: string[];
  /** Epoch milliseconds, like every internaldate in the store. */
  internaldate?: number;
  size?: number;
  seen?: boolean;
}

export interface SpineIngestResult {
  store: string;
  account: number;
  folder: string;
  uid: number;
  size: number;
  subject: string;
  messageId: string;
  threadKey: string;
  contentHash: string;
  stored: boolean;
}

export interface SpineQueryResult {
  rows: unknown[];
  changes: number;
  insertId: number;
}

export interface SpineOptions {
  /** core.wasm bytes, or a fetch() promise for them. */
  wasm: BufferSource | Promise<Response>;
  /** Worker URL; defaults to ./store-worker.js next to this module. */
  storeWorkerUrl?: string;
  /** Injected endpoint (tests); skips the Worker constructor. */
  storeEndpoint?: StoreClientEndpoint;
  log?: MailHostOptions["log"];
}

export interface Spine {
  version(): string;
  /** True when the store is OPFS-persistent (false only in a Node harness). */
  ready(): Promise<{ persistent: boolean; version: string }>;
  ensureSchema(store: string): Promise<void>;
  ingest(input: SpineIngestInput): Promise<SpineIngestResult>;
  query(store: string, query: string, args?: Record<string, unknown>): Promise<SpineQueryResult>;
  close(): void;
}

class LocalSpine implements Spine {
  private readonly host: MailHost;
  private readonly store: StoreClient;
  private readonly schemas = new Set<string>();

  constructor(host: MailHost, store: StoreClient) {
    this.host = host;
    this.store = store;
    // In-process core: no accounts seed is needed for mime/store ops.
    this.host.init({});
  }

  version(): string {
    return this.host.version();
  }

  async ready(): Promise<{ persistent: boolean; version: string }> {
    const persistent = await this.store.ready();
    return { persistent, version: this.version() };
  }

  async ensureSchema(store: string): Promise<void> {
    if (this.schemas.has(store)) return;
    await this.host.ensureSchema(store);
    this.schemas.add(store);
  }

  async ingest(input: SpineIngestInput): Promise<SpineIngestResult> {
    const store = input.store ?? (input.account && input.account > 0 ? `account:${input.account}` : "");
    if (!store) throw new Error("spine.ingest: provide store or a positive account");
    await this.ensureSchema(store);

    const opId = this.host.startOp("message.ingest", {
      store,
      ...(input.account !== undefined ? { account: input.account } : {}),
      folder: input.folder,
      uid: input.uid,
      rawB64: input.rawB64,
      ...(input.flags !== undefined ? { flags: input.flags } : {}),
      ...(input.internaldate !== undefined ? { internaldate: input.internaldate } : {}),
      ...(input.size !== undefined ? { size: input.size } : {}),
      ...(input.seen !== undefined ? { seen: input.seen } : {}),
    });
    if (opId < 0) throw new Error(`spine.ingest: op_start returned ${opId}`);
    const status = await this.host.drive(opId, { timeoutMs: 30000 });
    if (status.state !== "done") {
      const detail = status.error ? `${status.error.where}: ${status.error.detail}` : status.state;
      throw new Error(`spine.ingest failed (${detail})`);
    }
    return status.result as SpineIngestResult;
  }

  async query(store: string, query: string, args: Record<string, unknown> = {}): Promise<SpineQueryResult> {
    await this.ensureSchema(store);
    const opId = this.host.startOp("store.query", { store, query, args });
    if (opId < 0) throw new Error(`spine.query: op_start returned ${opId}`);
    const status = await this.host.drive(opId, { timeoutMs: 15000 });
    if (status.state !== "done") {
      const detail = status.error ? `${status.error.where}: ${status.error.detail}` : status.state;
      throw new Error(`spine.query failed (${detail})`);
    }
    return status.result as SpineQueryResult;
  }

  close(): void {
    this.host.close();
  }
}

function spawnStoreWorker(url: string): StoreClientEndpoint {
  const worker = new Worker(url, { type: "module" });
  return {
    post: (msg: StoreRequest) => worker.postMessage(msg),
    onReply: (cb: (msg: StoreReply) => void) => {
      worker.addEventListener("message", (ev: MessageEvent) => cb(ev.data as StoreReply));
    },
    onError: (cb: (err: Error) => void) => {
      worker.addEventListener("error", (ev: ErrorEvent) => cb(new Error(ev.message || "store worker failed to load")));
      worker.addEventListener("messageerror", () => cb(new Error("store worker message could not be deserialized")));
    },
    close: () => worker.terminate(),
  };
}

/**
 * Build the embedded spine. The relay is never connected; a missing store
 * worker (or OPFS) rejects `ready()` instead of silently running in memory.
 */
export async function createSpine(options: SpineOptions): Promise<Spine> {
  if (!options.storeEndpoint && !options.storeWorkerUrl) {
    throw new Error("createSpine: storeWorkerUrl is required (or inject a storeEndpoint)");
  }
  const endpoint = options.storeEndpoint ?? spawnStoreWorker(options.storeWorkerUrl!);
  const store = new StoreWorkerClient(endpoint);
  const host = await MailHost.load({
    wasm: options.wasm,
    store,
    storeClient: store,
    ...(options.log !== undefined ? { log: options.log } : {}),
  });
  // Surface an OPFS/worker failure at boot rather than on the first ingest.
  // A Worker that never starts (blocked module worker, no OPFS) would
  // otherwise leave ready() pending forever.
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      store.ready(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("store worker did not become ready within 20s (module Worker blocked or OPFS unavailable)")),
          20000,
        );
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
  return new LocalSpine(host, store);
}
