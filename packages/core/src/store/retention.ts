// Core-owned retention policy (D23). The policy is configurable — it is not a
// hidden constant — but the *logic* that applies it stays in the core. Every
// host passes the same policy shape at sm_init, so a phone, a desktop and the
// Thunderbird plugin cannot silently disagree about what eviction means.
//
// Safe default: no eviction at all. A policy must be supplied to enable it.
// Invalid configuration fails closed (sm_init returns -1).

import { Json, KIND_OBJ, KIND_ARR, KIND_STR, KIND_NUM, KIND_BOOL } from "../json/value.ts";

export const TIER_FULL: i32 = 3;
export const TIER_NO_RAW: i32 = 2;
export const TIER_NO_HTML: i32 = 1;
export const TIER_HEADERS: i32 = 0;

export class RetentionPolicy {
  maxAgeDays: i32 = 0; // 0 = unbounded
  maxBytes: i64 = 0; // 0 = unbounded
  minKeepDays: i32 = 0; // floor: never touch rows newer than this
  requireDurableCopy: bool = true; // never evict the last copy
  keepFlagged: bool = true; // starred/pinned are exempt (invariant 5)
  finalRowRemove: bool = false; // header-only row stays by default (Q2)
  tiers: string[] = ["raw", "body_html", "headers"];
}

function validTier(value: string): bool {
  return value == "raw" || value == "body_html" || value == "headers";
}

function knownKey(key: string): bool {
  return key == "maxAgeDays" || key == "maxBytes" || key == "minKeepDays" ||
    key == "requireDurableCopy" || key == "keepFlagged" || key == "finalRow" || key == "tiers";
}

/** Parse and validate a policy object. null means invalid; no input means default. */
export function parsePolicy(input: Json | null): RetentionPolicy | null {
  const out = new RetentionPolicy();
  if (input == null) return out;
  if (input.kind != KIND_OBJ || input.keys == null || input.vals == null) return null;
  const keys = input.keys!;
  for (let i = 0; i < keys.length; i++) if (!knownKey(keys[i])) return null;

  const age = input.get("maxAgeDays");
  if (age != null) {
    if (age.kind != KIND_NUM || age.numVal < 0 || age.numVal > 365000) return null;
    out.maxAgeDays = <i32>age.numVal;
  }
  const bytes = input.get("maxBytes");
  if (bytes != null) {
    if (bytes.kind != KIND_NUM || bytes.numVal < 0 || bytes.numVal > 9000000000000000.0) return null;
    out.maxBytes = <i64>bytes.numVal;
  }
  const floor = input.get("minKeepDays");
  if (floor != null) {
    if (floor.kind != KIND_NUM || floor.numVal < 0 || floor.numVal > 365000) return null;
    out.minKeepDays = <i32>floor.numVal;
  }
  const durable = input.get("requireDurableCopy");
  if (durable != null) {
    if (durable.kind != KIND_BOOL) return null;
    out.requireDurableCopy = durable.boolVal;
  }
  const flagged = input.get("keepFlagged");
  if (flagged != null) {
    if (flagged.kind != KIND_BOOL) return null;
    out.keepFlagged = flagged.boolVal;
  }
  const finalRow = input.get("finalRow");
  if (finalRow != null) {
    if (finalRow.kind != KIND_STR) return null;
    if (finalRow.strVal == "remove") out.finalRowRemove = true;
    else if (finalRow.strVal == "keep") out.finalRowRemove = false;
    else return null;
  }
  const tiers = input.get("tiers");
  if (tiers != null) {
    if (tiers.kind != KIND_ARR || tiers.items == null) return null;
    const items = tiers.items!;
    if (items.length > 3) return null;
    out.tiers = new Array<string>();
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (item.kind != KIND_STR || item.strVal == null || !validTier(item.strVal!)) return null;
      if (out.tiers.indexOf(item.strVal!) >= 0) return null;
      out.tiers.push(item.strVal!);
    }
  }
  if (out.maxAgeDays == 0 && out.maxBytes == 0) return null; // a policy must actually bound something
  return out;
}

/** FNV-1a over the raw message; identity fallback when Message-ID is absent. */
export function contentHash(raw: string): string {
  let hash: u32 = 0x811c9dc5;
  for (let i = 0; i < raw.length; i++) {
    hash ^= <u32>raw.charCodeAt(i);
    hash = hash * <u32>0x01000193;
  }
  return hash.toString(16);
}

export function policyJson(policy: RetentionPolicy): Json {
  const out = Json.emptyObj();
  out.setInt("maxAgeDays", <i64>policy.maxAgeDays);
  out.setNum("maxBytes", <f64>policy.maxBytes);
  out.setInt("minKeepDays", <i64>policy.minKeepDays);
  out.setBool("requireDurableCopy", policy.requireDurableCopy);
  out.setBool("keepFlagged", policy.keepFlagged);
  out.setStr("finalRow", policy.finalRowRemove ? "remove" : "keep");
  const tiers = Json.emptyArr();
  for (let i = 0; i < policy.tiers.length; i++) tiers.push(Json.ofStr(policy.tiers[i]));
  out.set("tiers", tiers);
  return out;
}

/** One store-level override; the key is the host's store name (e.g. account:1). */
class Override {
  store: string;
  policy: RetentionPolicy;
  constructor(store: string, policy: RetentionPolicy) {
    this.store = store;
    this.policy = policy;
  }
}

let DEFAULT: RetentionPolicy = new RetentionPolicy();
let OVERRIDES: Array<Override> = new Array<Override>();

/** Configure the default policy and any per-store overrides from sm_init. */
export function configureRetention(config: Json | null): i32 {
  DEFAULT = new RetentionPolicy();
  OVERRIDES = new Array<Override>();
  if (config == null) return 0;
  if (config.kind != KIND_OBJ) return -1;
  const def = config.get("default");
  const parsedDefault = parsePolicy(def);
  if (parsedDefault == null) return -1;
  DEFAULT = parsedDefault;
  const stores = config.get("stores");
  if (stores == null) return 0;
  if (stores.kind != KIND_OBJ || stores.keys == null || stores.vals == null) return -1;
  const keys = stores.keys!;
  const vals = stores.vals!;
  for (let i = 0; i < keys.length; i++) {
    const policy = parsePolicy(vals[i]);
    if (policy == null || keys[i].length == 0) return -1;
    OVERRIDES.push(new Override(keys[i], policy));
  }
  return 0;
}

/** Effective policy for a store: override wins, otherwise the default. */
export function policyFor(store: string): RetentionPolicy {
  for (let i = 0; i < OVERRIDES.length; i++) {
    if (OVERRIDES[i].store == store) return OVERRIDES[i].policy;
  }
  return DEFAULT;
}

/** Runtime policy update (no persistence — the host supplies config at boot). */
export function setPolicy(store: string, input: Json | null): i32 {
  const policy = parsePolicy(input);
  if (policy == null) return -1;
  for (let i = 0; i < OVERRIDES.length; i++) {
    if (OVERRIDES[i].store == store) {
      OVERRIDES[i].policy = policy;
      return 0;
    }
  }
  OVERRIDES.push(new Override(store, policy));
  return 0;
}
