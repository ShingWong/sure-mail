(function () {
"use strict";

// sure-mail native-messaging bridge for Thunderbird (D22 / M6).
// Shipped by scripts/package-xpi.mjs as an overlay into the plugin.
//
// Design rules: one connect attempt at startup, no retry storm, MV3-forward
// (browser namespace + promises), and total degradation to spine-only when
// the host is absent. Mail logic stays in core.wasm on the host side.

const NATIVE_HOST = "com.positronic.suremail";
let port = null;
const state = { status: "disconnected", detail: "not connected", lastProbe: null };

function publish() {
  try {
    browser.storage.local.set({ sureMailBridge: { ...state } });
  } catch (_) { /* storage may not be ready during startup */ }
}

function describeError(err) {
  return String((err && err.message) || err || "unknown error");
}

async function connect() {
  if (port) return true;
  try {
    port = browser.runtime.connectNative(NATIVE_HOST);
    port.onMessage.addListener((msg) => {
      if (msg && msg.id === 1) {
        state.status = "connected";
        state.detail = msg.state === "done" ? "ping ok" : "ping failed";
        state.lastProbe = msg;
        publish();
      }
    });
    port.onDisconnect.addListener(() => {
      port = null;
      state.status = "unavailable";
      state.detail = describeError(browser.runtime.lastError && browser.runtime.lastError.message);
      publish();
    });
    port.postMessage({ id: 1, kind: "ping" });
    return true;
  } catch (err) {
    port = null;
    state.status = "unavailable";
    state.detail = describeError(err);
    publish();
    return false;
  }
}

async function probe(kind, args) {
  if (!(await connect())) return { ok: false, error: state.detail };
  const id = 2;
  const response = new Promise((resolve) => {
    const listener = (msg) => {
      if (msg && msg.id === id) {
        port.onMessage.removeListener(listener);
        resolve(msg);
      }
    };
    port.onMessage.addListener(listener);
    port.postMessage({ id, kind, args });
  });
  const result = await response;
  state.lastProbe = result;
  state.status = result.state === "done" ? "connected" : "error";
  state.detail = result.state === "done" ? kind + " ok" : kind + " failed";
  publish();
  return { ok: result.state === "done", result };
}

browser.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || typeof message.type !== "string") return false;
  if (message.type === "SUREMAIL_BRIDGE_STATUS") {
    sendResponse({ ...state });
    return true;
  }
  if (message.type === "SUREMAIL_BRIDGE_PROBE") {
    probe(message.kind || "account.autodiscover", message.args || { address: "user@example.com" })
      .then(sendResponse, (err) => sendResponse({ ok: false, error: describeError(err) }));
    return true;
  }
  return false;
});

// Exactly one startup attempt. Absence is a visible state, never a crash loop.
connect();
})();
