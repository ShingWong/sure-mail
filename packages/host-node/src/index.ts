// sure-mail Node host: reference reactor + port implementations for
// core.wasm (plan/spec/abi.md §4-5).

export {
  MailCore,
  mailCoreAbi,
  type CoreExports,
  type MailCoreOptions,
  type OpError,
  type OpStatus,
  type DriveOptions,
} from "./core.ts";
export { executeEffect, type Effect, type ExecutorContext, type FeedFn } from "./executor.ts";
export { decodeBytes } from "./decode.ts";
export { dataPaths, storePath, type Paths } from "./paths.ts";
export { NetPorts, type NetEventSink, type NetOptions } from "./ports/net.ts";
export { StorePorts, type StoreResult } from "./ports/store.ts";
export { lookupRecord, type DnsResult } from "./ports/dns.ts";
export { fetchText, type HttpOptions, type HttpResult } from "./ports/http.ts";
export {
  startRelay,
  createLoopbackRelayHandler,
  isLoopbackHost,
  type RelayHandle,
  type RelayOptions,
  type LoopbackRelayOptions,
} from "./relay.ts";
export {
  startStaticServer,
  startUiHost,
  checkUpdate,
  downloadUpdate,
  applyUpdate,
  updateRelaunchArgs,
  type StaticServerOptions,
  type StaticServerHandle,
  type UiHostOptions,
  type UiHostHandle,
  type UpdateOptions,
  type UpdateManifest,
} from "./serve.ts";
