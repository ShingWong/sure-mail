// Retention ops (D23): the policy is configurable, the enforcement is not.
// All SQL is core-owned (queries.ts + explicit statements here); the host only
// executes effects. `retention.apply` is dry-run by default in the planner
// sense: callers pass dryRun:true to see the decision without writing.
//
// Levels: 3 full, 2 raw dropped, 1 body_html dropped, 0 header-only.

import { Json, KIND_ARR } from "../json/value.ts";
import { Op, OpFactory, OpHandler, Runtime } from "../runtime/ops.ts";
import { now_ms } from "../runtime/ports.ts";
import { emitNamedQuery, emitSql } from "./handler.ts";
import { accountKey } from "./schema.ts";
import {
  policyFor,
  policyJson,
  setPolicy,
  TIER_HEADERS,
  RetentionPolicy,
} from "./retention.ts";

const DAY_MS: f64 = 86400000.0;

function flagged(flags: string): bool {
  return flags.indexOf("\\Flagged") >= 0;
}

class PolicyHandler implements OpHandler {
  onFeed(_op: Op, _kind: string, _data: Json): i32 {
    return 0;
  }
  onCancel(_op: Op): void {}
}

/** Get or set the effective policy for a store. Invalid input => op_start -1. */
export class RetentionPolicyFactory implements OpFactory {
  runtime: Runtime;
  constructor(runtime: Runtime) {
    this.runtime = runtime;
  }
  create(args: Json, op: Op): OpHandler | null {
    const store = args.getString("store", "");
    const input = args.get("policy");
    if (store.length == 0) return null;
    if (input != null && setPolicy(store, input) < 0) return null;
    const out = Json.emptyObj();
    out.setStr("store", store);
    out.set("policy", policyJson(policyFor(store)));
    op.complete(out);
    return new PolicyHandler();
  }
}

class ApplyHandler implements OpHandler {
  runtime: Runtime;
  store: string;
  policy: RetentionPolicy;
  account: i32;
  folder: string;
  dryRun: bool;
  phase: i32 = 0;
  budgetExceeded: bool = false;
  remaining: i64 = 0;
  considered: i32 = 0;
  degraded: i32 = 0;
  removed: i32 = 0;
  blocked: i32 = 0;
  conflicts: i32 = 0;
  bytesFreed: i64 = 0;
  cutoff: i64 = 0;

  constructor(runtime: Runtime, op: Op, store: string, policy: RetentionPolicy, account: i32, folder: string, dryRun: bool) {
    this.runtime = runtime;
    this.store = store;
    this.policy = policy;
    this.account = account;
    this.folder = folder;
    this.dryRun = dryRun;
    const days = policy.maxAgeDays > 0 ? policy.maxAgeDays : policy.minKeepDays;
    // messages.internaldate is epoch milliseconds (parseImapDate), so the
    // cutoff must be milliseconds too.
    this.cutoff = <i64>(now_ms() - <f64>days * DAY_MS);
    const args = Json.emptyObj();
    if (account >= 0) args.setInt("account", <i64>account);
    if (folder.length > 0) args.setStr("folder", folder);
    emitNamedQuery(runtime, op, store, "retention_usage", args);
  }

  private finish(op: Op): void {
    const out = Json.emptyObj();
    out.setInt("considered", <i64>this.considered);
    out.setInt("degraded", <i64>this.degraded);
    out.setInt("removed", <i64>this.removed);
    out.setInt("blocked", <i64>this.blocked);
    out.setInt("conflicts", <i64>this.conflicts);
    out.setInt("bytesFreed", this.bytesFreed);
    out.setBool("dryRun", this.dryRun);
    op.complete(out);
  }

  /**
   * Degrade the logical payload and the copy's payload level. The body is
   * shared by every copy; the level and durability are per location.
   */
  private emitDegrade(
    op: Op,
    account: i32,
    folderId: string,
    uid: i32,
    uidvalidity: i32,
    messageId: string,
    target: i32,
  ): void {
    let messageSql: string;
    if (target == TIER_HEADERS) {
      messageSql = "UPDATE messages SET raw = NULL, body_html = NULL, body_text = NULL, attachments = '[]' WHERE id = ?";
    } else if (target == 1) {
      messageSql = "UPDATE messages SET raw = NULL, body_html = NULL WHERE id = ?";
    } else {
      messageSql = "UPDATE messages SET raw = NULL WHERE id = ?";
    }
    const messageParams = Json.emptyArr();
    messageParams.push(Json.ofStr(messageId));
    emitSql(this.runtime, op, this.store, messageSql, messageParams);

    const locationParams = Json.emptyArr();
    locationParams.push(Json.ofInt(<i64>target));
    locationParams.push(Json.ofStr(accountKey(account)));
    locationParams.push(Json.ofStr(folderId));
    locationParams.push(Json.ofInt(<i64>uid));
    locationParams.push(Json.ofInt(<i64>uidvalidity));
    emitSql(
      this.runtime,
      op,
      this.store,
      "UPDATE message_locations SET payload_level = ? WHERE account_id = ? AND folder_id = ? AND uid = ? AND uidvalidity = ?",
      locationParams,
    );
  }

  /** Remove one copy; the orphan trigger removes the logical message last. */
  private emitRemove(op: Op, account: i32, folderId: string, uid: i32, uidvalidity: i32): void {
    const params = Json.emptyArr();
    params.push(Json.ofStr(accountKey(account)));
    params.push(Json.ofStr(folderId));
    params.push(Json.ofInt(<i64>uid));
    params.push(Json.ofInt(<i64>uidvalidity));
    emitSql(
      this.runtime,
      op,
      this.store,
      "DELETE FROM message_locations WHERE account_id = ? AND folder_id = ? AND uid = ? AND uidvalidity = ?",
      params,
    );
  }

  onFeed(op: Op, kind: string, data: Json): i32 {
    if (kind != "store.result") return 0;
    const err = data.get("error");
    if (err != null) {
      op.fail(err.getInt("code", -5), err.getString("where", "store"), err.getString("detail", "store error"));
      return 0;
    }
    if (this.phase == 0) {
      const rows = data.get("rows");
      let bytes: i64 = 0;
      if (rows != null && rows.kind == KIND_ARR && rows.items != null && rows.items!.length > 0) {
        bytes = <i64>rows.items![0].getNum("bytes", 0);
      }
      this.budgetExceeded = this.policy.maxBytes > 0 && bytes > this.policy.maxBytes;
      this.remaining = this.budgetExceeded ? bytes - this.policy.maxBytes : 0;
      const args = Json.emptyObj();
      args.setInt("cutoff", this.cutoff);
      if (this.account >= 0) args.setInt("account", <i64>this.account);
      if (this.folder.length > 0) args.setStr("folder", this.folder);
      emitNamedQuery(this.runtime, op, this.store, "retention_candidates", args);
      this.phase = 1;
      return 0;
    }

    const rows = data.get("rows");
    if (rows == null || rows.kind != KIND_ARR || rows.items == null) {
      this.finish(op);
      return 0;
    }
    const ageEligible = this.policy.maxAgeDays > 0;
    if (!ageEligible && !this.budgetExceeded) {
      this.finish(op); // budget-only policy, currently under budget
      return 0;
    }
    const target = 3 - this.policy.tiers.length;
    const items = rows.items!;
    for (let i = 0; i < items.length; i++) {
      if (!ageEligible && this.remaining <= 0) break;
      const row = items[i];
      this.considered++;
      const account = row.getInt("account", 0);
      const folder = row.getString("folder", "");
      const uid = row.getInt("uid", 0);
      const uidvalidity = row.getInt("uidvalidity", 0);
      const messageId = row.getString("message_id", "");
      const level = row.getInt("payload_level", 3);
      const size = <i64>row.getNum("size", 0);
      if (this.policy.keepFlagged && flagged(row.getString("flags", ""))) {
        this.blocked++;
        continue;
      }
      if (this.policy.requireDurableCopy && row.getString("durability", "") != "server") {
        this.blocked++;
        this.conflicts++; // last copy: surface, never delete
        continue;
      }
      if (this.policy.finalRowRemove && level <= TIER_HEADERS && size > 0) {
        if (!this.dryRun) this.emitRemove(op, account, folder, uid, uidvalidity);
        this.removed++;
        this.bytesFreed += size;
        this.remaining -= size;
        continue;
      }
      if (level > target) {
        if (!this.dryRun) this.emitDegrade(op, account, folder, uid, uidvalidity, messageId, target);
        this.degraded++;
        // raw is the dominant cost; the precise number is host-side, but the
        // planner reports a conservative lower bound for the dry run.
        const freed = level == 3 && target < 3 ? size / 2 : 0;
        this.bytesFreed += freed;
        this.remaining -= freed;
      }
    }
    this.finish(op);
    return 0;
  }

  onCancel(_op: Op): void {}
}

export class RetentionApplyFactory implements OpFactory {
  runtime: Runtime;
  constructor(runtime: Runtime) {
    this.runtime = runtime;
  }
  create(args: Json, op: Op): OpHandler | null {
    const store = args.getString("store", "");
    if (store.length == 0) return null;
    const policy = policyFor(store);
    if (policy.maxAgeDays == 0 && policy.maxBytes == 0) return null; // eviction disabled
    const account = <i32>args.getNum("account", -1);
    const folder = args.getString("folder", "");
    const dryRun = args.getBool("dryRun", false);
    return new ApplyHandler(this.runtime, op, store, policy, account, folder, dryRun);
  }
}
