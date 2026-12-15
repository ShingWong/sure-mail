// Dashboard row for the embedded-core spine. Overlay shipped by
// scripts/package-xpi.mjs. Clicking it boots (or reports) the in-process
// core.wasm + OPFS store, independent of the native bridge.
(function () {
  const anchor = document.getElementById("tab-suremail-bridge");
  if (!anchor) return;

  let el = document.getElementById("tab-suremail-spine");
  if (!el) {
    el = document.createElement("div");
    el.id = "tab-suremail-spine";
    if (anchor.parentNode) anchor.parentNode.insertBefore(el, anchor.nextSibling);
  }
  el.title = "Click to start the embedded core (core.wasm + OPFS, no relay)";
  el.style.cursor = "pointer";

  function render(value) {
    const s = value || { status: "checking", detail: "waiting for the background" };
    let text = "Sure-mail spine: " + s.status;
    if (s.version) text += " · core " + s.version;
    if (s.persistent === true) text += " · persistent";
    if (s.persistent === false) text += " · in-memory";
    if (s.detail && s.status !== "ready") text += " · " + s.detail;
    el.textContent = text;
  }

  function requestBoot() {
    render({ status: "checking", detail: "starting" });
    try {
      // The background listens for this key and publishes sureMailSpine.
      browser.storage.local.set({ sureMailSpineRequest: Date.now() }).catch((err) => {
        render({ status: "unavailable", detail: String((err && err.message) || err) });
      });
    } catch (err) {
      render({ status: "unavailable", detail: String((err && err.message) || err) });
    }
  }

  render({ status: "checking", detail: "opening spine" });
  requestBoot();
  try {
    browser.storage.local.get("sureMailSpine").then((r) => {
      const value = r && r.sureMailSpine;
      if (value) render(value);
    }).catch(() => {});
    browser.storage.onChanged.addListener((changes, area) => {
      if (area === "local" && changes.sureMailSpine) render(changes.sureMailSpine.newValue);
    });
  } catch (_) {
    /* storage is optional; the row still renders the request state */
  }
  el.addEventListener("click", requestBoot);
})();
