// The shared loader handshake over the real core.wasm and the asc bindings.
// sure-mail keeps its own op reactor, so this proves the handshake (compile,
// instantiate through asc, read sm_version, no-op init) without handing effect
// execution to the helper.
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomFillSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { instantiate } from "@shing.wong/sure-mail-core";
import { mountWasmCore } from "@shing.wong/sure-wasm-helper/wasm-loader";
import { MailCore, mailCoreAbi } from "../src/index.ts";
import { decodeBytes } from "../src/decode.ts";

const require = createRequire(import.meta.url);
const wasmPath = require.resolve("@shing.wong/sure-mail-core/wasm");

test("mountWasmCore mounts the asc sm_* core and reads its version", async () => {
  const state = { core: null };
  const ports = {
    now_ms: () => Date.now(),
    random_bytes: (ptr, len) => {
      randomFillSync(new Uint8Array(state.core.memory.buffer, ptr, len));
    },
    decode_text: (ptr, len, charset) =>
      decodeBytes(new Uint8Array(state.core.memory.buffer, ptr, len), charset),
  };

  let usedInstantiate = false;
  const handle = await mountWasmCore({
    wasmBytes: readFileSync(wasmPath),
    ports,
    instantiate: async (module, imports) => {
      usedInstantiate = true;
      const core = await instantiate(module, { "sm.host": imports.sure, env: {} });
      state.core = core;
      return core;
    },
    abi: mailCoreAbi,
    onEffect: () => {
      throw new Error("the helper must never execute sure-mail's domain effects");
    },
  });

  assert.equal(usedInstantiate, true);
  assert.match(String(handle.abiVersion), /^\d+\.\d+\.\d+$/);
  assert.equal(handle.instance.sm_version(), handle.abiVersion);
  // The loader's init is a no-op; MailCore still owns the real sequence.
  assert.equal(handle.feed("echo.data", { ok: true }), 0);
});

test("MailCore.load uses the same handshake and doctor's checks still pass", async () => {
  const core = await MailCore.load({ log: () => {} });
  try {
    assert.match(core.version(), /^\d+\.\d+\.\d+$/);
    assert.equal(core.init({}), 0);

    const imports = WebAssembly.Module.imports(new WebAssembly.Module(readFileSync(core.wasmPath)));
    const allowed = new Set(["sm.host:now_ms", "sm.host:random_bytes", "sm.host:decode_text", "env:abort"]);
    assert.deepEqual(
      imports.filter((entry) => !allowed.has(`${entry.module}:${entry.name}`)),
      [],
    );

    const opId = core.startOp("echo", { msg: "doctor" });
    if (opId > 0) core.feedExternal("echo.data", { id: opId, echo: "ok" });
    const status = opId > 0 ? await core.drive(opId, { timeoutMs: 3000 }) : null;
    assert.equal(status?.state, "done");
  } finally {
    core.close();
  }
});
