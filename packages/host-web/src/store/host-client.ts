// Browser store client backed by the local `sure-mail serve --ui` host. The
// Node host executes the core-owned SQL against the same SQLite files the CLI
// uses, so the GUI and the command line share one registry and one store per
// account. Without the local host (a static/deployed page), createMailHost
// falls back to the sqlite-wasm worker + OPFS instead.
import type { StoreExecutor, StoreResult } from "./client.ts";

const HEADERS = { "x-sure-mail": "1", "content-type": "application/json" } as const;

/** Is a local host exposing the shared store at this origin? */
export async function hostStoreAvailable(fetchImpl: typeof fetch = fetch): Promise<boolean> {
  // A bare `fetch` reference is illegal in a browser window — bind it.
  const fetchBound = fetchImpl.bind(globalThis);
  try {
    const res = await fetchBound("/__store", { headers: { "x-sure-mail": "1" }, signal: AbortSignal.timeout(2000) });
    if (!res.ok) return false;
    const info = (await res.json()) as { ok?: boolean; shared?: boolean };
    return info.ok === true && info.shared === true;
  } catch {
    return false;
  }
}

/** Store port that forwards store.exec to the local Node host. */
export class HostStoreClient implements StoreExecutor {
  private readonly fetchImpl: typeof fetch;

  constructor(fetchImpl: typeof fetch = fetch) {
    this.fetchImpl = fetchImpl.bind(globalThis);
  }

  async ready(): Promise<boolean> {
    return true; // availability was probed before construction
  }

  async exec(store: string, sql: string, params: unknown[]): Promise<StoreResult> {
    const res = await this.fetchImpl("/__store", {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify({ store, sql, params }),
    });
    if (!res.ok) throw new Error(`shared store HTTP ${res.status}`);
    const reply = (await res.json()) as { ok?: boolean; result?: StoreResult; error?: string };
    if (!reply.ok || !reply.result) throw new Error(reply.error ?? "shared store failed");
    return reply.result;
  }

  close(): void {
    // The local host owns the DB handles; the page closing must not close them.
  }
}
