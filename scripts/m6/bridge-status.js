// Dashboard row for the native-messaging bridge. Overlay shipped by
// scripts/package-xpi.mjs. Clicking it sends a DNS/MX autoconfig probe through
// the bridge so the in-Thunderbird e2e can assert a real round trip.
(function () {
  const el = document.getElementById("tab-suremail-bridge");
  if (!el) return;
  el.title = "Click to probe DNS/MX autoconfig through sure-mail host";
  el.style.cursor = "pointer";

  function render(value) {
    const s = value || { status: "disconnected", detail: "not connected" };
    let text;
    if (s.status === "connected") {
      const probe = s.lastProbe && s.lastProbe.result;
      const candidates = probe && probe.candidates ? probe.candidates.length : null;
      text = "Sure-mail bridge: connected · " + s.detail +
        (candidates === null ? "" : " · " + candidates + " candidates");
    } else {
      text = "Sure-mail bridge: " + s.status + " · " + s.detail;
    }
    el.textContent = text;
  }

  browser.storage.local.get("sureMailBridge").then((r) => render(r.sureMailBridge));
  browser.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && changes.sureMailBridge) render(changes.sureMailBridge.newValue);
  });
  el.addEventListener("click", () => {
    el.textContent = "Sure-mail bridge: probing…";
    browser.runtime.sendMessage({
      type: "SUREMAIL_BRIDGE_PROBE",
      kind: "account.autodiscover",
      args: { address: "user@example.com" },
    }).then((r) => {
      if (!r || !r.ok) el.textContent = "Sure-mail bridge: probe failed · " + ((r && r.error) || "unknown");
    });
  });
})();
