(function () {
"use strict";

// sure-mail embedded-core spine adapter for Thunderbird (D25 / M6).
// Shipped by scripts/package-xpi.mjs next to spine/spine.js.
//
// Load order: spine/spine.js (the IIFE bundle, globalThis.SureMailSpine)
// then this file. Nothing here parses or stores mail itself: it converts a
// plugin message (`messages.getRaw`, folder/key) into the spine's
// `message.ingest` contract, where core.wasm owns both the parse and the SQL.
//
// MV3-forward: `browser.*` promises only, no MV2-only APIs, no background-page
// assumptions beyond `Worker`/OPFS (Firefox MV3 event pages have both). When
// the bundle or OPFS is missing the state is a visible "unavailable" — never
// a load-time throw and never a silent in-memory store.

const STATE_KEY = "sureMailSpine";
const state = { status: "unavailable", detail: "spine not started", version: null, persistent: null };
let spinePromise = null;

function describeError(err) {
  return String((err && err.message) || err || "unknown error");
}

function publish(patch) {
  Object.assign(state, patch);
  try {
    browser.storage.local.set({ [STATE_KEY]: { ...state } });
  } catch (_) {
    /* storage may not be ready during startup */
  }
}

/** Deterministic positive id for non-numeric plugin identifiers. */
function stableId(value) {
  const s = String(value === undefined || value === null ? "" : value);
  if (/^\d+$/.test(s)) {
    const n = Number(s);
    if (n > 0 && n <= 2147483647) return n;
    if (n > 0) return (n % 2147483646) + 1;
  }
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return ((h >>> 0) % 2147483646) + 1;
}

function toBase64(bytes) {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

async function getSpine() {
  const factory = globalThis.SureMailSpine;
  if (!factory || typeof factory.createSpine !== "function") {
    throw new Error("spine bundle missing (spine/spine.js did not load)");
  }
  if (spinePromise) return spinePromise;
  spinePromise = factory
    .createSpine({
      wasm: fetch(browser.runtime.getURL("spine/core.wasm")),
      storeWorkerUrl: browser.runtime.getURL("spine/store-worker.js"),
      log: (level, msg) => level !== "debug" && console.log(`[sure-mail spine] ${level}: ${msg}`),
    })
    .then(async (spine) => {
      const ready = await spine.ready();
      publish({ status: "ready", detail: "core " + ready.version, version: ready.version, persistent: ready.persistent });
      return spine;
    })
    .catch((err) => {
      spinePromise = null;
      publish({ status: "unavailable", detail: describeError(err) });
      throw err;
    });
  return spinePromise;
}

/** Raw bytes for a plugin message, when the caller did not inline them. */
async function rawBase64(request) {
  if (typeof request.rawB64 === "string" && request.rawB64.length > 0) return request.rawB64;
  if (!browser.messages || typeof browser.messages.getRaw !== "function") {
    throw new Error("rawB64 required: browser.messages.getRaw is not available");
  }
  if (request.messageId === undefined || request.messageId === null) {
    throw new Error("rawB64 or messageId is required");
  }
  const raw = await browser.messages.getRaw(request.messageId);
  const buffer = raw instanceof ArrayBuffer ? raw : await raw.arrayBuffer();
  return toBase64(new Uint8Array(buffer));
}

/** Ingest one plugin message; returns the core's stored-row summary. */
async function ingest(request) {
  const spine = await getSpine();
  const folder = String(request.folder || "INBOX");
  const accountKey = request.account !== undefined ? request.account : request.accountId;
  const account = stableId(accountKey !== undefined ? "account:" + accountKey : "account:default");
  const uidSource = request.uid !== undefined ? request.uid : request.key !== undefined ? request.key : request.messageId;
  const uid = stableId(uidSource !== undefined ? folder + ":" + uidSource : folder + ":0");
  const rawB64 = await rawBase64(request);

  const result = await spine.ingest({
    account,
    folder,
    uid,
    rawB64,
    ...(Array.isArray(request.flags) ? { flags: request.flags } : {}),
    ...(typeof request.internaldate === "number" ? { internaldate: request.internaldate } : {}),
    ...(typeof request.size === "number" ? { size: request.size } : {}),
    ...(request.seen === true ? { seen: true } : {}),
  });
  publish({ status: "ready", detail: "ingested uid " + result.uid });
  return result;
}

async function query(request) {
  const spine = await getSpine();
  const accountKey = request.account !== undefined ? request.account : request.accountId;
  const store = typeof request.store === "string" && request.store.length > 0
    ? request.store
    : "account:" + stableId(accountKey !== undefined ? "account:" + accountKey : "account:default");
  return spine.query(store, String(request.query || "messages"), request.args || {});
}

async function status() {
  // An explicit STATUS request boots the spine exactly once (the dashboard
  // row is the user's "start it" affordance); a failure stays visible.
  try {
    const spine = await getSpine();
    const ready = await spine.ready();
    publish({ status: "ready", detail: "core " + ready.version, version: ready.version, persistent: ready.persistent });
  } catch (_) {
    /* getSpine already published the failure */
  }
  return { ...state };
}

// Dashboard pages ask for a boot by writing a request key; storage events
// are broadcast to every extension context and cannot collide with another
// listener's sendResponse (unlike runtime.sendMessage).
browser.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes.sureMailSpineRequest && changes.sureMailSpineRequest.newValue) {
    status();
  }
});

browser.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || typeof message.type !== "string") return false;
  if (message.type === "SUREMAIL_SPINE_STATUS") {
    status().then(sendResponse, (err) => sendResponse({ status: "unavailable", detail: describeError(err) }));
    return true;
  }
  if (message.type === "SUREMAIL_SPINE_INGEST") {
    ingest(message.request || message).then(
      (result) => sendResponse({ ok: true, result }),
      (err) => sendResponse({ ok: false, error: describeError(err) }),
    );
    return true;
  }
  if (message.type === "SUREMAIL_SPINE_QUERY") {
    query(message.request || message).then(
      (result) => sendResponse({ ok: true, result }),
      (err) => sendResponse({ ok: false, error: describeError(err) }),
    );
    return true;
  }
  return false;
});

// Plugin code in the same background scope can call this directly.
globalThis.sureMailSpine = { ingest, query, status };

// Do not boot on load: an unused plugin must not pay for core.wasm. The first
// ingest (or an explicit STATUS query) starts the spine exactly once.
publish(state);
})();
