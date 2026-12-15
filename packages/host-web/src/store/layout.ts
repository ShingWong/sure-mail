// Store name → SQLite path, mirroring the Node host's paths.ts exactly: the
// layout is part of the core contract ("registry" | "account:<id>"), not a
// host choice. When the page is served by `sure-mail serve --ui`, these names
// resolve on the Node host to the SAME files the CLI uses (via /__store), so
// there is one registry and one store per account. The OPFS paths below are
// the fallback for a page with no local host; under the sahpool VFS the
// directory segments are virtual and only the distinct string matters.

/** Data root the store names resolve under. */
const ROOT = "sure-mail";

/** Map a store.exec `store` name to its SQLite path (host-node parity). */
export function storePath(store: string): string {
  if (store === "registry") return `${ROOT}/registry.sqlite`;
  if (store.startsWith("account:")) {
    const id = Number(store.slice("account:".length));
    if (!Number.isInteger(id) || id < 1) throw new Error(`bad store name: ${store}`);
    return `${ROOT}/accounts/${id}/mail.sqlite`;
  }
  throw new Error(`unknown store: ${store}`);
}
