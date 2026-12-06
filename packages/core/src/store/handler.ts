// store.query op: named, core-owned reads through store.exec effects.
// Args: {store, query, args?} -> result {rows} (or {error} via feed).
//
// The "schema" query is special: it runs a small migration sequence
// (schema.ts owns every statement — the host never invents SQL):
//   phase 0: SCHEMA_V4 DDL           (idempotent, IF NOT EXISTS)
//   phase 1: check accounts.setup_source (pragma_table_info)
//   phase 2: check accounts.smtp_host
//   phase 6: check accounts.socket_type
//   phase 8: check messages.message_id
//   missing columns: ALTER TABLE ... ADD COLUMN (v1..v4-era files only)
//   phase 4: PRAGMA user_version = 5 -> complete
// Result keeps the generic {rows, changes, insertId} shape.

import { Json, KIND_ARR, KIND_NULL } from "../json/value.ts";
import { Op, OpFactory, OpHandler, Runtime } from "../runtime/ops.ts";
import { ERR_INVALID_ARG } from "../runtime/errors.ts";
import { namedQuery } from "./queries.ts";
import {
  HAS_MESSAGE_ID,
  HAS_SETUP_SOURCE,
  HAS_SMTP_HOST,
  HAS_SOCKET_TYPE,
  HAS_V6_MESSAGES,
  MIGRATE_ADD_RETENTION,
  MIGRATE_ADD_SETUP_SOURCE,
  MIGRATE_ADD_SMTP,
  MIGRATE_ADD_SOCKET_TYPE,
  MIGRATE_V6_BEGIN,
  MIGRATE_V6_COMMIT,
  MIGRATE_V6_FK_CHECK,
  MIGRATE_V6_ROLLBACK,
  MIGRATE_V6_SWAP,
  READ_USER_VERSION,
  SCHEMA_V5,
  SCHEMA_VERSION,
  STAMP_USER_VERSION,
} from "./schema.ts";

class StoreQueryHandler implements OpHandler {
  runtime: Runtime;

  constructor(runtime: Runtime, op: Op, store: string, sql: string, params: Json) {
    this.runtime = runtime;
    const eff = Json.emptyObj();
    eff.setStr("kind", "store.exec");
    eff.setStr("store", store);
    eff.setStr("sql", sql);
    eff.set("params", params);
    runtime.emitEffect(op, eff);
  }

  onFeed(op: Op, kind: string, data: Json): i32 {
    if (kind != "store.result") return 0;
    const err = data.get("error");
    if (err != null && err.kind != KIND_NULL) {
      const code = err.getInt("code", -5);
      op.fail(code, err.getString("where", "store"), err.getString("detail", "store error"));
      return 0;
    }
    const out = Json.emptyObj();
    out.set("rows", data.get("rows") != null ? data.get("rows")! : Json.emptyArr());
    out.setInt("changes", <i64>data.getInt("changes", 0));
    out.setInt("insertId", <i64>data.getInt("insertId", 0));
    op.complete(out);
    return 0;
  }

  onCancel(_op: Op): void {}
}

/** Migration-aware schema op (v1 -> v5: setup_source, smtp/transport, drafts, retention columns). */
class SchemaHandler implements OpHandler {
  runtime: Runtime;
  store: string;
  phase: i32 = 20;
  lastChanges: i32 = 0;
  lastInsertId: i32 = 0;

  constructor(runtime: Runtime, op: Op, store: string) {
    this.runtime = runtime;
    this.store = store;
    this.emit(op, READ_USER_VERSION);
  }

  private emit(op: Op, sql: string): void {
    const eff = Json.emptyObj();
    eff.setStr("kind", "store.exec");
    eff.setStr("store", this.store);
    eff.setStr("sql", sql);
    const params = Json.emptyArr();
    eff.set("params", params);
    this.runtime.emitEffect(op, eff);
  }

  private complete(op: Op): void {
    const out = Json.emptyObj();
    out.set("rows", Json.emptyArr());
    out.setInt("changes", <i64>this.lastChanges);
    out.setInt("insertId", <i64>this.lastInsertId);
    op.complete(out);
  }

  onFeed(op: Op, kind: string, data: Json): i32 {
    if (kind != "store.result") return 0;
    const err = data.get("error");
    if (err != null && err.kind != KIND_NULL) {
      const code = err.getInt("code", -5);
      op.fail(code, err.getString("where", "store"), err.getString("detail", "store error"));
      return 0;
    }
    this.lastChanges = data.getInt("changes", 0);
    this.lastInsertId = data.getInt("insertId", 0);

    // Phase 20: read the stamp before touching the schema. A v6 file must not
    // run the v5 DDL (its indexes reference v5-only columns).
    if (this.phase == 20) {
      let version = 0;
      const rows = data.get("rows");
      if (rows != null && rows.kind == KIND_ARR && rows.length > 0) {
        version = rows.at(0)!.getInt("user_version", 0);
      }
      if (version > SCHEMA_VERSION) {
        op.fail(-3, "schema", "user_version " + (<i64>version).toString() + " is newer than " + (<i64>SCHEMA_VERSION).toString());
        return 0;
      }
      if (version == SCHEMA_VERSION) {
        this.complete(op);
        return 0;
      }
      this.phase = 0;
      this.emit(op, SCHEMA_V5);
      return 0;
    }

    if (this.phase == 0) {
      this.phase = 1;
      this.emit(op, HAS_SETUP_SOURCE);
      return 0;
    }
    if (this.phase == 1) {
      if (hasRows(data)) {
        this.phase = 2;
        this.emit(op, HAS_SMTP_HOST);
      } else {
        this.phase = 5; // ALTER runs before the next check
        this.emit(op, MIGRATE_ADD_SETUP_SOURCE);
      }
      return 0;
    }
    if (this.phase == 2) {
      if (hasRows(data)) {
        this.phase = 6;
        this.emit(op, HAS_SOCKET_TYPE);
      } else {
        this.phase = 3;
        this.emit(op, MIGRATE_ADD_SMTP);
      }
      return 0;
    }
    if (this.phase == 3) {
      this.phase = 6;
      this.emit(op, HAS_SOCKET_TYPE);
      return 0;
    }
    if (this.phase == 5) {
      this.phase = 2;
      this.emit(op, HAS_SMTP_HOST);
      return 0;
    }
    if (this.phase == 6) {
      if (hasRows(data)) {
        this.phase = 8;
        this.emit(op, HAS_MESSAGE_ID);
      } else {
        this.phase = 7;
        this.emit(op, MIGRATE_ADD_SOCKET_TYPE);
      }
      return 0;
    }
    if (this.phase == 7) {
      this.phase = 8;
      this.emit(op, HAS_MESSAGE_ID);
      return 0;
    }
    if (this.phase == 8) {
      if (hasRows(data)) {
        this.phase = 4;
        this.emit(op, STAMP_USER_VERSION);
      } else {
        this.phase = 9;
        this.emit(op, MIGRATE_ADD_RETENTION);
      }
      return 0;
    }
    if (this.phase == 9) {
      this.phase = 4;
      this.emit(op, STAMP_USER_VERSION);
      return 0;
    }
    if (this.phase == 4) {
      this.phase = 10;
      this.emit(op, HAS_V6_MESSAGES);
      return 0;
    }

    // v5 -> v6, in one transaction with foreign keys off. The swap asserts
    // the foreign-key graph before committing; a violation rolls back.
    if (this.phase == 10) {
      if (hasRows(data)) {
        this.complete(op);
        return 0;
      }
      this.phase = 11;
      this.emit(op, MIGRATE_V6_BEGIN);
      return 0;
    }
    if (this.phase == 11) {
      this.phase = 12;
      this.emit(op, MIGRATE_V6_SWAP);
      return 0;
    }
    if (this.phase == 12) {
      this.phase = 13;
      this.emit(op, MIGRATE_V6_FK_CHECK);
      return 0;
    }
    if (this.phase == 13) {
      if (hasRows(data)) {
        this.phase = 15;
        this.emit(op, MIGRATE_V6_ROLLBACK);
        return 0;
      }
      this.phase = 14;
      this.emit(op, MIGRATE_V6_COMMIT);
      return 0;
    }
    if (this.phase == 14) {
      this.complete(op);
      return 0;
    }
    if (this.phase == 15) {
      op.fail(-5, "schema", "v6 migration left foreign-key violations");
      return 0;
    }

    this.complete(op);
    return 0;
  }

  onCancel(_op: Op): void {}
}

function hasRows(data: Json): bool {
  const rows = data.get("rows");
  return rows != null && rows.kind == KIND_ARR && rows.length > 0;
}

export class StoreQueryFactory implements OpFactory {
  runtime: Runtime;

  constructor(runtime: Runtime) {
    this.runtime = runtime;
  }

  create(args: Json, op: Op): OpHandler | null {
    const store = args.getString("store", "");
    const name = args.getString("query", "");
    if (store.length == 0 || name.length == 0) return null;
    if (name == "schema") return new SchemaHandler(this.runtime, op, store);
    const inner = args.get("args");
    const queryArgs = inner != null ? inner : Json.emptyObj();
    const query = namedQuery(name, queryArgs);
    if (query == null) return null;
    return new StoreQueryHandler(this.runtime, op, store, query.sql, query.params);
  }
}

/** Emit a named-query store.exec for an in-flight op; returns the effect id. */
export function emitNamedQuery(runtime: Runtime, op: Op, store: string, name: string, args: Json): i32 {
  const query = namedQuery(name, args);
  if (query == null) {
    op.fail(ERR_INVALID_ARG, "query", name);
    return -1;
  }
  const eff = Json.emptyObj();
  eff.setStr("kind", "store.exec");
  eff.setStr("store", store);
  eff.setStr("sql", query.sql);
  eff.set("params", query.params);
  return runtime.emitEffect(op, eff);
}

/** Convenience for handlers: an inline store.exec with params. */
export function emitSql(runtime: Runtime, op: Op, store: string, sql: string, params: Json): i32 {
  const eff = Json.emptyObj();
  eff.setStr("kind", "store.exec");
  eff.setStr("store", store);
  eff.setStr("sql", sql);
  eff.set("params", params);
  return runtime.emitEffect(op, eff);
}
