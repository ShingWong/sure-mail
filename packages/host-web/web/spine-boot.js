// Harness boot for the embedded-core spine. External file (not inline) so the
// page runs under the same CSP an extension page has: no 'unsafe-inline'.
(function () {
  const out = document.getElementById("out");
  window.__spineBoot = (async () => {
    try {
      const spine = await SureMailSpine.createSpine({
        wasm: fetch(new URL("core.wasm", location.href)),
        storeWorkerUrl: new URL("store-worker.js", location.href).toString(),
        log: (level, msg) => level !== "debug" && (out.textContent += `\n[${level}] ${msg}`),
      });
      window.spine = spine;
      const ready = await spine.ready();
      window.__spineReady = ready;
      out.textContent = `core ${ready.version}, persistent ${ready.persistent}`;
      return ready;
    } catch (err) {
      out.textContent = `spine failed: ${err && err.message ? err.message : err}`;
      throw err;
    }
  })();
})();
