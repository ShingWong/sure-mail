// Local UI host and self-update wiring.
//
// The generic parts of this file now come from `@shing.wong/sure-wasm-helper`:
// `createLoopbackHost` owns the two loopback servers (UI + WebSocket relay),
// cross-origin isolation, MIME types, traversal rejection and the relay's 426
// response; `createSelfUpdater` owns manifest checks, verified downloads and
// the rename-based swap. What stays here is product behaviour: the `/__store`
// bridge to the CLI's SQLite files, `/__update` endpoints, the mail relay wire
// protocol and the sure-mail manifest/asset naming.
//
// The headers are still load-bearing: cross-origin isolation (COOP + COEP) is
// what gives the page OPFS sync access handles and SharedArrayBuffer. Without
// it the store worker cannot persist.

import { basename, posix } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  createLoopbackHost,
  type LoopbackHostHandle,
} from "@shing.wong/sure-wasm-helper/loopback-host";
import {
  createSelfUpdater,
  type FetchLike,
  type SelfUpdater,
} from "@shing.wong/sure-wasm-helper/updater";
import { dataPaths, storePath } from "./paths.ts";
import { StorePorts } from "./ports/store.ts";
import {
  createLoopbackRelayHandler,
  isLoopbackHost,
} from "./relay.ts";

export interface UpdateManifest {
  version: string;
  tag: string;
  notes?: string;
  released?: string;
  assets: Record<string, { build: string; url: string; sha256: string; size: number; builtAt?: string }>;
}

export interface UpdateOptions {
  /** The running build stamp, e.g. "0.1.0 (build d169369a1871)". */
  current: string;
  /** Manifest location. Defaults to the published manifest. */
  manifestUrl?: string;
}

export interface StaticServerOptions {
  /** Directory to serve (the built UI, e.g. `packages/ui/dist-web`). */
  outDir: string;
  /** Port to listen on; `0` picks a free one. */
  port?: number;
  /** Bind address — loopback by default, like the relay. */
  host?: string;
  /** Enables `GET /__update` (check) and `POST /__update/download`. */
  update?: UpdateOptions;
  /**
   * Expose `GET /__store` (probe) and `POST /__store` (store.exec) so the
   * browser host uses the SAME SQLite files as the CLI, not its own OPFS copy.
   * Off by default: the dev harness serves the same UI without a local host.
   */
  sharedStore?: boolean;
  /** Override the data root (defaults to SURE_MAIL_HOME or ~/.sure-mail). */
  storeRoot?: string;
}

export interface UiHostOptions extends StaticServerOptions {
  /** WebSocket relay port; `0` picks a free one. */
  relayPort?: number;
  /** The helper launches a browser unless this is true. Defaults to true:
   * the packaged launcher owns the double-click browser-open behaviour. */
  noOpen?: boolean;
  /** Accept self-signed upstream certs (mock/live testing only). */
  allowSelfSigned?: boolean;
  maxFrameBytes?: number;
  log?: (msg: string) => void;
}

export interface UiHostHandle extends StaticServerHandle {
  relayPort: number;
  relayUrl: string;
}

const DEFAULT_MANIFEST = "https://positronic-ai.us/downloads/sure-mail/latest.json";

/** Only the packaged SEA build may replace itself: a source-run host has
 * process.execPath === node, and swapping that would replace node itself. */
function packagedBuild(): boolean {
  const stamp = process.env["SURE_MAIL_BUILD"];
  return typeof stamp === "string" && stamp.length > 0 && !basename(process.execPath).toLowerCase().startsWith("node");
}

function currentBuildOf(current: string): string {
  return /build ([0-9a-f]+)/i.exec(current)?.[1] ?? "";
}

function currentVersionOf(current: string): string {
  return current.replace(/\s*\(build [^)]*\)\s*$/i, "").trim() || current;
}

function createUpdater(options: UpdateOptions, fetchImpl?: FetchLike): SelfUpdater {
  return createSelfUpdater({
    appName: "sure-mail",
    manifestUrl: options.manifestUrl ?? DEFAULT_MANIFEST,
    currentVersion: currentVersionOf(options.current),
    currentBuild: currentBuildOf(options.current),
    // The packager records the build time (directly, or from the SEA
    // executable's mtime in the CLI). Without it a hash-only comparison cannot
    // tell a newer local build from an older published release.
    currentBuiltAt: process.env["SURE_MAIL_BUILD_DATE"],
    env: process.env,
    // Relaunch with the caller's original arguments, not the launcher's
    // rewritten `serve --ui --ui-dir <old build>`.
    launchEnv: "SURE_MAIL_LAUNCH_ARGS",
    relaunchArgs: updateRelaunchArgs(),
    ...(fetchImpl ? { fetchImpl } : {}),
  });
}

/** Everything the UI needs to say "you are on build X, latest is Y". */
export async function checkUpdate(options: UpdateOptions): Promise<Record<string, unknown>> {
  const manifestUrl = options.manifestUrl ?? DEFAULT_MANIFEST;
  // The helper returns its normalised asset, not the manifest's presentation
  // fields (tag/notes/released). Capture a clone of the manifest response so
  // the UI keeps the same shape it has always consumed.
  const captured: { manifest: UpdateManifest | null } = { manifest: null };
  const fetchImpl: FetchLike = async (input, init) => {
    const response = await fetch(input, init);
    if (String(input) === manifestUrl) {
      try {
        captured.manifest = (await response.clone().json()) as UpdateManifest;
      } catch {
        // Presentation details are optional; the check result still stands.
      }
    }
    return response;
  };
  const info = await createUpdater(options, fetchImpl).check();
  if (!info.ok || !info.asset) {
    return {
      ok: false,
      current: options.current,
      selfUpdate: packagedBuild(),
      error: info.error ?? "no update information",
    };
  }
  const asset = info.asset;
  const manifest = captured.manifest;
  return {
    ok: true,
    current: options.current,
    currentBuild: currentBuildOf(options.current),
    latest: {
      version: manifest?.version ?? "",
      build: asset.build ?? info.latest,
      tag: manifest?.tag ?? "",
      notes: manifest?.notes ?? "",
      size: asset.size ?? 0,
    },
    available: info.updateAvailable,
    ...(info.reason
      ? { reason: info.reason, released: manifest?.released ?? "" }
      : {}),
    selfUpdate: packagedBuild(),
  };
}

export interface StaticServerHandle {
  port: number;
  url: string;
  close(): Promise<void>;
}

/**
 * The arguments the caller actually passed, before the packaged launcher
 * rewrote them into `serve --ui --ui-dir <this build>`. The launcher records the
 * originals in SURE_MAIL_LAUNCH_ARGS: relaunching with the rewritten argv would
 * pin the new build to the OLD build's UI directory and keep serving stale
 * assets. Outside a packaged binary there is nothing to undo, so argv is used
 * as-is.
 */
export function updateRelaunchArgs(
  argv: string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const raw = env["SURE_MAIL_LAUNCH_ARGS"];
  if (typeof raw === "string" && raw.length > 0) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.every((item) => typeof item === "string")) {
        return parsed as string[];
      }
    } catch {
      // A malformed value must not break an update; fall back to argv.
    }
  }
  return argv;
}

/**
 * Replace the running executable with the latest verified payload, then relaunch.
 *
 * The swap cannot happen in this process: on Windows a running image cannot be
 * overwritten (it can be renamed, which is how the helper does it). So the
 * downloaded build is started with `--apply-update <pid> <target>`; it waits for
 * this process to exit, swaps, and starts the new build with the caller's
 * original arguments. The previous build stays beside the target as `<name>.old`,
 * so a bad update is a rename away from undone.
 */
export async function applyUpdate(options: UpdateOptions): Promise<Record<string, unknown>> {
  // A host started from a source checkout has process.execPath === the node
  // binary. Letting the helper swap that would replace node itself, not the
  // app. Refuse here, before any manifest fetch or download.
  if (!packagedBuild()) {
    return {
      ok: false,
      error:
        "This host was started from source, not the packaged sure-mail binary, so it cannot replace itself. " +
        "Stop it and start the new build manually.",
    };
  }
  const result = await createUpdater(options).apply();
  if (!result.ok) {
    return {
      ok: false,
      ...(result.code ? { code: result.code } : {}),
      error: result.error ?? "update failed",
    };
  }
  return {
    ok: true,
    restarting: true,
    path: result.path,
    target: result.target,
    build: result.build,
  };
}

/**
 * Download this platform's latest payload, verifying its sha256.
 *
 * It lands in the user's Downloads folder rather than replacing the running
 * executable: on Windows a process cannot overwrite its own image, so applying
 * an update needs a restart (or a helper that waits for exit). Telling someone
 * where the file is, with a hash that matches, is honest; replacing their app
 * behind their back is not something a first version should do.
 */
export async function downloadUpdate(options: UpdateOptions): Promise<Record<string, unknown>> {
  const result = await createUpdater(options).download();
  if (!result.ok || !result.path) {
    return {
      ok: false,
      ...(result.code ? { code: result.code } : {}),
      error: result.error ?? "download failed",
    };
  }
  return {
    ok: true,
    path: result.path,
    bytes: result.bytes,
    size: result.bytes,
    build: result.build,
    sha256: result.sha256,
    name: basename(result.path),
  };
}

/** Read a bounded JSON request body (store.exec payloads are small). */
async function jsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    size += buf.length;
    if (size > 8 * 1024 * 1024) throw new Error("request body too large");
    chunks.push(buf);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

interface ProductEndpoints {
  handle(req: IncomingMessage, res: ServerResponse): Promise<boolean>;
  close(): void;
}

/**
 * The sure-mail endpoints layered in front of the helper's static server.
 * Returning true means the request was fully handled.
 */
function createProductEndpoints(options: StaticServerOptions): ProductEndpoints {
  // One StorePorts for the lifetime of the server — the same implementation the
  // CLI uses, on the same files under SURE_MAIL_HOME. The browser sends core-owned
  // SQL, never host-invented statements.
  const paths = options.sharedStore ? dataPaths(options.storeRoot) : null;
  const stores = paths ? new StorePorts((store) => storePath(paths, store)) : null;

  return {
    close(): void {
      stores?.closeAll();
    },
    async handle(req, res): Promise<boolean> {
      // A URL path is POSIX by definition. `path.normalize` on Windows would turn
      // "/__update/apply" into "\__update\apply" and the endpoint checks below
      // (string equality) would never match — a Windows-only 404 that no Linux
      // test can see.
      const path = posix.normalize(new URL(req.url ?? "/", "http://localhost").pathname);

      // Shared store: the browser host sends core-owned SQL here instead of
      // keeping a second OPFS copy, so the CLI and the GUI read and write the
      // very same registry.sqlite and per-account files. Loopback-only, with the
      // custom header a cross-origin form cannot set.
      if (path === "/__store") {
        // The probe answers even without a shared store so the page can fall
        // back to OPFS without a 404 showing up as a console error.
        if (req.method === "GET") {
          res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
          res.end(JSON.stringify({ ok: true, shared: stores !== null }));
          return true;
        }
        if (!stores) {
          res.writeHead(404).end("not found");
          return true;
        }
        if (req.method !== "POST") {
          res.writeHead(405).end("method not allowed");
          return true;
        }
        if (req.headers["x-sure-mail"] !== "1") {
          res.writeHead(403).end("forbidden");
          return true;
        }
        try {
          const body = (await jsonBody(req)) as { store?: unknown; sql?: unknown; params?: unknown };
          if (typeof body.store !== "string" || typeof body.sql !== "string" || !Array.isArray(body.params)) {
            res.writeHead(400, { "content-type": "application/json; charset=utf-8" });
            res.end(JSON.stringify({ ok: false, error: "need store, sql and params[]" }));
            return true;
          }
          const result = stores.exec(body.store, body.sql, body.params);
          res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
          res.end(JSON.stringify({ ok: true, result }));
        } catch (err) {
          res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: false, error: String(err instanceof Error ? err.message : err) }));
        }
        return true;
      }

      // Update endpoints. The page cannot replace a file or start a process, so
      // the host does it; these are loopback-only with the server and require a
      // custom header, which a cross-origin form cannot set.
      if (path === "/__update" || path === "/__update/download" || path === "/__update/apply") {
        if (!options.update) {
          res.writeHead(404).end("not found");
          return true;
        }
        if (req.method === "POST" && req.headers["x-sure-mail"] !== "1") {
          res.writeHead(403).end("forbidden");
          return true;
        }
        try {
          if (path === "/__update") {
            const info = await checkUpdate(options.update);
            res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
            res.end(JSON.stringify(info));
            return true;
          }
          const result =
            path === "/__update/apply" ? await applyUpdate(options.update) : await downloadUpdate(options.update);
          res.writeHead(result.ok ? 200 : 500, {
            "content-type": "application/json; charset=utf-8",
            "cache-control": "no-store",
          });
          res.end(JSON.stringify(result));
          // Only after the response has flushed: this process owns the image being
          // replaced, so it has to be gone before the helper can swap it.
          if (path === "/__update/apply" && result.ok) {
            setTimeout(() => process.exit(0), 400).unref();
          }
        } catch (err) {
          res.writeHead(500, { "content-type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: false, error: String(err instanceof Error ? err.message : err) }));
        }
        return true;
      }
      return false;
    },
  };
}

/**
 * Serve the UI and the relay in one process. The helper owns both listeners,
 * cross-origin isolation, MIME types, 404s and the relay port's 426 response;
 * sure-mail supplies the store/update endpoints and the relay protocol.
 */
export async function startUiHost(options: UiHostOptions): Promise<UiHostHandle> {
  const host = options.host ?? "127.0.0.1";
  // Relay security posture: loopback only. The helper would bind whatever it is
  // given; this product refuses to expose an unauthenticated relay/UI.
  if (!isLoopbackHost(host)) {
    throw new Error(`relay binds loopback only; refusing host '${host}'`);
  }
  const endpoints = createProductEndpoints(options);
  const relay = createLoopbackRelayHandler({ allowSelfSigned: options.allowSelfSigned });
  let handle: LoopbackHostHandle;
  try {
    handle = await createLoopbackHost({
      appName: "sure-mail",
      uiDir: options.outDir,
      port: options.port ?? 8788,
      relayPort: options.relayPort ?? 8787,
      host,
      noOpen: options.noOpen ?? true,
      ...(options.maxFrameBytes !== undefined ? { maxFrameBytes: options.maxFrameBytes } : {}),
      onHttp: (req, res) => endpoints.handle(req, res),
      onWsMessage: relay,
      ...(options.log ? { log: options.log } : {}),
    });
  } catch (error) {
    endpoints.close();
    throw error;
  }
  return {
    port: handle.uiPort,
    url: handle.uiUrl,
    relayPort: handle.relayPort,
    relayUrl: handle.relayUrl,
    close: async () => {
      endpoints.close();
      await handle.close();
    },
  };
}

/**
 * Serve `outDir` alone. Kept as a thin compatibility wrapper for the dev
 * harness and tests: the helper always starts a relay, so it binds an
 * ephemeral relay port that nobody uses.
 */
export async function startStaticServer(options: StaticServerOptions): Promise<StaticServerHandle> {
  const host = await startUiHost({ ...options, relayPort: 0, noOpen: true });
  return { port: host.port, url: host.url, close: host.close };
}
