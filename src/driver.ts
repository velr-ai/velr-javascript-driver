import { isAbsolute } from "node:path";
import { types } from "node:util";

import {
  buildQueryOptions,
  CellKind,
  check,
  checkNoErr,
  cStringToString,
  decodeCellAt,
  ensureNoNul,
  freeQueryParams,
  getBindings,
  isNullPointer,
  makeStrView,
  optStrViewToString,
  outInt,
  outPtr,
  pointerToBuffer,
  registerVectorCallback,
  sizeToNumber,
  strViewToString,
  unregisterVectorCallback,
  type ExplainPlanMetaRaw,
  type ExplainStatementMetaRaw,
  type ExplainStepMetaRaw,
  type MigrationReportRaw,
  type NativePointer,
  type QueryOptionsRaw
} from "./ffi/koffi.js";
import { VelrError, VelrStateError, VelrTypeError, nativeError } from "./errors.js";
import { invalidQueryOption } from "./query-arguments.js";
import { createQueryControl, workerQueryControl, type InternalQueryOptions } from "./query-control.js";
import type {
  CellAsJsOptions,
  CellType,
  CellValue,
  CreateOptions,
  ExplainPlan,
  ExplainPlanMeta,
  ExplainStatement,
  ExplainStatementMeta,
  ExplainStep,
  ExplainStepMeta,
  MigrationReport,
  OpenOptions,
  QueryOptions,
  VectorEmbedder
} from "./types.js";

interface ChildHandle {
  close(): void;
}

interface ParentHandle {
  registerChild(child: ChildHandle): void;
  unregisterChild(child: ChildHandle): void;
}

interface NamedSavepointEntry {
  name: string;
  ptr: NativePointer;
  active: boolean;
}

interface NamedSavepointController {
  readonly name: string;
  isActive(): boolean;
  release(): void;
  rollback(): void;
}

type RowMapper<T> = (row: readonly Cell[], index: number) => T;

function closeChildren(children: Set<ChildHandle>): void {
  const snapshot = [...children].reverse();
  children.clear();
  for (const child of snapshot) {
    child.close();
  }
}

function requireOpen(ptr: NativePointer, what: string): NativePointer {
  if (isNullPointer(ptr)) throw new VelrStateError(`${what} is closed`, { detail: "ClosedHandle" });
  return ptr;
}

function requireSynchronousResult(result: unknown, message: string): void {
  if (result !== null && (typeof result === "object" || typeof result === "function") &&
      "then" in result && typeof result.then === "function") {
    if (types.isPromise(result)) void result.catch(() => {});
    throw new VelrTypeError(message);
  }
}

function arrowIpcBuffer(bytes: Buffer | Uint8Array): Buffer {
  if (!(bytes instanceof Uint8Array)) {
    throw new VelrTypeError("Arrow IPC bytes must be a Buffer or Uint8Array");
  }
  if (bytes.byteLength === 0) {
    throw new VelrTypeError("Arrow IPC bytes cannot be empty");
  }
  if (Buffer.isBuffer(bytes)) return bytes;
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function withQueryOptions<T>(
  cypher: string,
  options: InternalQueryOptions | undefined,
  run: (raw: QueryOptionsRaw | null, control: NativePointer) => T
): T {
  const invalidOption = invalidQueryOption(options);
  if (invalidOption) throw new VelrTypeError(invalidOption);
  const borrowed = options?.[workerQueryControl];
  const owned = borrowed === undefined && options?.timeoutMs !== undefined
    ? createQueryControl(options.timeoutMs)
    : undefined;
  try {
    const { raw, paramsHandle } = buildQueryOptions(options?.maxResultRows, options?.params, cypher);
    try {
      return run(raw, borrowed ?? owned?.ptr ?? null);
    } finally {
      freeQueryParams(paramsHandle);
    }
  } finally {
    owned?.free();
  }
}

function explainIndex(index: number, name: string): number {
  if (!Number.isSafeInteger(index) || index < 0) {
    throw new VelrTypeError(`${name} must be a non-negative safe integer`);
  }
  return index;
}

/**
 * One value returned by a Velr result table.
 *
 * Use `asJs()` for normal application code, or inspect `type`, `i64`, `f64`,
 * and `data` when a lossless representation is required.
 */
export class Cell {
  /** Runtime cell kind. */
  readonly type: CellType;

  /** Integer payload for `bool` and `int64` cells. */
  readonly i64: bigint;

  /** Floating-point payload for `double` cells. */
  readonly f64: number;

  /** Raw UTF-8 bytes for `text` and `json` cells. */
  readonly data: Buffer;

  /**
   * Create a cell with its kind and matching payload: `i64` for bool/int64,
   * `f64` for double, and UTF-8 `data` for text/JSON. Defaults are zero/empty.
   * Most applications receive cells from query results.
   */
  constructor(type: CellType, i64 = 0n, f64 = 0, data: Buffer = Buffer.alloc(0)) {
    this.type = type;
    this.i64 = i64;
    this.f64 = f64;
    this.data = data;
  }

  /**
   * Convert this cell to an idiomatic JavaScript value.
   *
   * By default, JSON cells are parsed, text cells are decoded as UTF-8, and
   * int64 cells become `number` only when the value is safe.
   */
  asJs(options: CellAsJsOptions = {}): CellValue {
    const int64 = options.int64 ?? "number-or-bigint";
    const parseJson = options.parseJson ?? true;
    const decodeText = options.decodeText ?? true;

    switch (this.type) {
      case "null":
        return null;
      case "bool":
        return this.i64 !== 0n;
      case "int64":
        if (int64 === "bigint") return this.i64;
        if (int64 === "string") return this.i64.toString();
        if (int64 === "number") return Number(this.i64);
        return this.i64 <= BigInt(Number.MAX_SAFE_INTEGER) &&
          this.i64 >= BigInt(Number.MIN_SAFE_INTEGER)
          ? Number(this.i64)
          : this.i64;
      case "double":
        return this.f64;
      case "text":
        return decodeText ? this.data.toString("utf8") : Buffer.from(this.data);
      case "json":
        if (!decodeText) return Buffer.from(this.data);
        return parseJson
          ? (JSON.parse(this.data.toString("utf8")) as CellValue)
          : this.data.toString("utf8");
    }
  }

  /**
   * Decode a `text` or `json` cell as UTF-8.
   *
   * Throws `VelrTypeError` for numeric, boolean, or null cells.
   */
  asString(): string {
    if (this.type !== "text" && this.type !== "json") {
      throw new VelrTypeError(`cannot convert ${this.type} cell to string`);
    }
    return this.data.toString("utf8");
  }

  /** Return a copy of the raw byte payload for this cell. */
  asBuffer(): Buffer {
    return Buffer.from(this.data);
  }

  /** @internal Convert a raw C ABI cell into a JavaScript `Cell`. */
  static fromRaw(raw: any): Cell {
    const kind = Number(raw.ty);
    switch (kind) {
      case CellKind.Null:
        return new Cell("null");
      case CellKind.Bool:
        return new Cell("bool", BigInt(raw.i64_ ?? 0));
      case CellKind.Int64:
        return new Cell("int64", BigInt(raw.i64_ ?? 0));
      case CellKind.Double:
        return new Cell("double", 0n, Number(raw.f64_ ?? 0));
      case CellKind.Text:
        return new Cell("text", 0n, 0, pointerToBuffer(raw.ptr, raw.len, "text cell"));
      case CellKind.Json:
        return new Cell("json", 0n, 0, pointerToBuffer(raw.ptr, raw.len, "json cell"));
      default:
        throw new VelrError(`unknown Velr cell type ${kind}`);
    }
  }
}

/**
 * Synchronous Velr database connection.
 *
 * Import from the main package:
 *
 * ```ts
 * import { Velr } from "@velr-ai/velr";
 * ```
 *
 * The direct driver calls the native library on the current Node.js thread. Use
 * `VelrWorker` from `@velr-ai/velr/worker` when query execution should run in a worker
 * thread.
 */
export class Velr implements ParentHandle {
  #ptr: NativePointer;
  #children = new Set<ChildHandle>();
  #vectorCallbacks = new Map<string, NativePointer>();

  private constructor(ptr: NativePointer) {
    this.#ptr = ptr;
  }

  /**
   * Open a database for reading and writing.
   *
   * Pass `null` or omit `path` for an in-memory database. A file path opens or
   * creates a persistent database. Fulltext and vector indexes require a
   * file-backed database. Opening does not migrate older supported databases;
   * use `needsMigration()` and `migrate()` before graph queries or transactions.
   * Pass `options.extensions` to register trusted native extensions on this connection.
   * Close the connection after its queries and results are finished. Invalid arguments
   * throw `VelrTypeError`; open failures throw `VelrError`.
   */
  static open(path: string | null = null, options: OpenOptions = {}): Velr {
    return Velr.#open(path, options, false);
  }

  /**
   * Create a new database and return its open connection.
   *
   * Pass a new file path, or `null` or `":memory:"` for an in-memory database.
   * Use `options.inlineEdgeProperties` to choose the property at creation.
   * Existing paths, invalid options, and unsupported runtimes raise an error.
   * Close the returned connection or use it with `using`.
   */
  static create(path: string | null = null, options: CreateOptions = {}): Velr {
    if (path != null) ensureNoNul(path, "database path");
    const { inlineEdgeProperties = [] } = options;
    if (!Array.isArray(inlineEdgeProperties) || inlineEdgeProperties.some((key) => typeof key !== "string")) {
      throw new VelrTypeError("inlineEdgeProperties must be an array of property names");
    }
    for (const key of inlineEdgeProperties) ensureNoNul(key, "inline edge property name");
    const { lib } = getBindings();
    if (!lib.velr_create) {
      throw new VelrError("loaded Velr runtime does not expose velr_create");
    }
    const outDb = outPtr();
    const outErrValue = outPtr();
    const count = inlineEdgeProperties.length;
    check(lib.velr_create(path, count === 0 ? null : inlineEdgeProperties, count, outDb, outErrValue), outErrValue);
    if (isNullPointer(outDb[0])) throw new VelrError("velr_create returned null database");
    return new Velr(outDb[0]);
  }

  /**
   * Open an existing supported database for reads, without creating,
   * initializing, migrating, or repairing it. Migrate a supported older database
   * on a writable connection, then reopen read-only connections before querying.
   * Pass `options.extensions` to register trusted native extensions for reads.
   * Close when finished. Missing files and unsupported schemas throw `VelrError`.
   */
  static openReadonly(path: string, options: OpenOptions = {}): Velr {
    return Velr.#open(path, options, true);
  }

  static #open(path: string | null, options: OpenOptions, readonly: boolean): Velr {
    if (typeof path === "string") ensureNoNul(path, "database path");
    else if (readonly || path !== null) throw new VelrTypeError("database path must be a string");

    const { extensions = [] } = options;
    if (!Array.isArray(extensions)) throw new VelrTypeError("extensions must be an array");
    const configs = Array.from(extensions, (extension) => {
      const { path: library, memoryLimitBytes } = extension ?? {};
      if (typeof library !== "string" || !isAbsolute(library)) {
        throw new VelrTypeError("native extension path must be absolute");
      }
      ensureNoNul(library, "native extension path");
      if (!Number.isSafeInteger(memoryLimitBytes) || memoryLimitBytes <= 0) {
        throw new VelrTypeError("native extension memory limit must be a positive safe integer");
      }
      return { path: library, memory_limit_bytes: memoryLimitBytes };
    });

    const { lib } = getBindings();
    const outDb = outPtr();
    const outErrValue = outPtr();
    const openSymbol = readonly ? "velr_open_existing_readonly" : "velr_open";
    if (configs.length) {
      const symbol = readonly ? "velr_open_existing_readonly_with_extensions" : "velr_open_with_extensions";
      const open = lib[symbol];
      if (!open) throw new VelrError(`loaded Velr runtime does not expose ${symbol}`);
      check(open(path, configs, configs.length, outDb, outErrValue), outErrValue);
    } else if (readonly && path !== null) {
      if (!lib.velr_open_existing_readonly) {
        throw new VelrError(`loaded Velr runtime does not expose ${openSymbol}`);
      }
      check(lib.velr_open_existing_readonly(path, outDb, outErrValue), outErrValue);
    } else {
      check(lib.velr_open(path, outDb, outErrValue), outErrValue);
    }
    if (isNullPointer(outDb[0])) throw new VelrError(`${openSymbol} returned null database`);
    return new Velr(outDb[0]);
  }

  /** Whether this connection has already been closed. */
  get closed(): boolean {
    return isNullPointer(this.#ptr);
  }

  /**
   * Return a copy of the inline edge property names in configured order.
   *
   * The selection remains available after reopening the database. Returns an
   * empty array when no property is selected. A closed connection or runtime
   * that cannot report the selection raises an error.
   */
  inlineEdgeProperties(): string[] {
    const db = this.ptr();
    const { lib } = getBindings();
    if (!lib.velr_inline_edge_properties_json) {
      throw new VelrError("loaded Velr runtime does not expose velr_inline_edge_properties_json");
    }
    const outJson = outPtr();
    const outErrValue = outPtr();
    check(lib.velr_inline_edge_properties_json(db, outJson, outErrValue), outErrValue);
    const result = outJson[0];
    if (isNullPointer(result)) throw new VelrError("velr_inline_edge_properties_json returned null JSON");
    try {
      const names: unknown = JSON.parse(cStringToString(result, "inline edge properties"));
      if (!Array.isArray(names) || names.some((name) => typeof name !== "string")) {
        throw new VelrError("inline edge properties did not decode to a string array");
      }
      return names;
    } finally {
      lib.velr_string_free(result);
    }
  }

  /** @internal Register a child handle owned by this connection. */
  registerChild(child: ChildHandle): void {
    this.#children.add(child);
  }

  /** @internal Unregister a child handle owned by this connection. */
  unregisterChild(child: ChildHandle): void {
    this.#children.delete(child);
  }

  /** Return the schema version stored in the opened database. */
  schemaVersion(): number {
    const out = outInt();
    const outErrValue = outPtr();
    check(getBindings().lib.velr_schema_version(this.ptr(), out, outErrValue), outErrValue);
    return out[0];
  }

  /** Return the schema version expected by the loaded Velr runtime. */
  currentSchemaVersion(): number {
    const out = outInt();
    const outErrValue = outPtr();
    check(getBindings().lib.velr_current_schema_version(this.ptr(), out, outErrValue), outErrValue);
    return out[0];
  }

  /** Return `true` when the database schema is older than the runtime schema. */
  needsMigration(): boolean {
    const out = outInt();
    const outErrValue = outPtr();
    check(getBindings().lib.velr_needs_migration(this.ptr(), out, outErrValue), outErrValue);
    return out[0] !== 0;
  }

  /**
   * Explicitly migrate a writable database to the current schema and return
   * its versions, status, and applied steps. Call from maintenance code outside
   * an active transaction; read-only or failed migrations throw `VelrError`.
   * Migrate supported older databases before graph queries or transactions;
   * reopen read-only connections after another connection migrates the file.
   */
  migrate(): MigrationReport {
    const report: MigrationReportRaw = {};
    const outErrValue = outPtr();
    const { lib } = getBindings();
    check(lib.velr_migrate(this.ptr(), report, outErrValue), outErrValue);
    try {
      const stepsText = cStringToString(report.steps ?? null, "migration steps");
      return {
        fromVersion: report.from_version ?? 0,
        toVersion: report.to_version ?? 0,
        status: report.status === 1 ? "migrated" : "already_current",
        steps: stepsText.length === 0 ? [] : stepsText.split(",").filter(Boolean)
      };
    } finally {
      lib.velr_migration_report_clear(report);
    }
  }

  /**
   * Compact a writable current-schema database file outside any open
   * transaction. Returns no value; unmet prerequisites and maintenance
   * failures throw `VelrError`.
   */
  vacuum(): void {
    const vacuum = getBindings().lib.velr_vacuum;
    if (!vacuum) {
      throw new VelrError("loaded Velr runtime does not expose velr_vacuum");
    }
    const outErrValue = outPtr();
    check(vacuum(this.ptr(), outErrValue), outErrValue);
  }

  /**
   * Register or replace a synchronous vector embedder.
   *
   * Embedder-backed vector indexes reference this name from
   * `CREATE VECTOR INDEX ... OPTIONS { indexConfig: { embedder: 'name' } }`.
   * Register it separately on each connection that needs embeddings, including
   * after reopening a database; registration is not persisted with the file.
   * Registration itself, index creation/recovery, indexed writes or their
   * commit, and text queries through vector procedures can request embeddings.
   * Register before performing those operations. If an embedder-backed index
   * has pending transaction updates, searching it fails until the transaction
   * commits or rolls back.
   *
   * Stored-vector indexes, such as `CREATE VECTOR INDEX ... ON (n.embedding)`,
   * index the vector/list property directly and do not use a registered
   * embedder. They query with numeric vectors/lists.
   *
   * `OPTIONS { indexConfig: ... }` configures Velr vector indexes. Prefer
   * `` `vector.dimensions` `` and `` `vector.similarity_function` `` where they exist;
   * `dimensions` and `metric` are accepted aliases. `embedder` names a registered callback for
   * `ON EACH [...]` indexes, `embedder_fingerprint` stores application model/version metadata,
   * and `cache_policy` controls embedder-output caching with `required`, `best_effort`, or
   * `none`. It defaults to `required` with an embedder and `none` without one. Stored-vector
   * indexes require `none`. HNSW tuning uses `` `vector.hnsw.m` `` (`1..512`),
   * `` `vector.hnsw.ef_construction` `` (`1..3200`), and
   * `` `vector.hnsw.ef_search` `` (`1..3200`; default `64`). Velr validates
   * embedding dimensions and finite values.
   *
   * Direct-driver callbacks must return synchronously. Use `VelrWorker` when
   * your embedder needs asynchronous work. Registration retains the callback
   * until replacement or connection close. Return one finite vector per input
   * in input order and with the requested dimensions. Do not call the same
   * connection from the callback; its failure fails the requesting operation.
   * Names must be nonempty and contain no NUL. Invalid names or callbacks throw
   * `VelrTypeError`; a closed connection throws `VelrStateError`. Unavailable
   * runtime support or registration/index failures throw `VelrError`.
   */
  registerVectorEmbedder(name: string, embedder: VectorEmbedder): void {
    if (typeof name !== "string") throw new VelrTypeError("vector embedder name must be a string");
    if (name.length === 0) throw new VelrTypeError("vector embedder name cannot be empty");
    ensureNoNul(name, "vector embedder name");
    if (typeof embedder !== "function") throw new VelrTypeError("vector embedder must be a function");

    const { lib } = getBindings();
    if (!lib.velr_register_vector_embedder) {
      throw new VelrError("loaded Velr runtime does not expose velr_register_vector_embedder");
    }

    const callback = registerVectorCallback(embedder);
    const oldCallback = this.#vectorCallbacks.get(name);
    const outErrValue = outPtr();
    const nameView = makeStrView(name);
    try {
      check(
        lib.velr_register_vector_embedder(this.ptr(), nameView.view, callback, null, null, outErrValue),
        outErrValue
      );
      if (oldCallback) unregisterVectorCallback(oldCallback);
      this.#vectorCallbacks.set(name, callback);
    } catch (err) {
      unregisterVectorCallback(callback);
      throw err;
    }
  }

  /**
   * Bind an Arrow IPC file/Feather v2 payload as a logical table.
   *
   * The bytes are borrowed only for the duration of the call. IPC streams are
   * not accepted. Query the name with `UNWIND BIND('name') AS row`.
   * Invalid arguments throw `VelrTypeError`; import failures throw `VelrError`.
   */
  bindArrowIpc(logical: string, ipcBytes: Buffer | Uint8Array): void {
    ensureNoNul(logical, "logical table name");
    const buffer = arrowIpcBuffer(ipcBytes);
    const { lib } = getBindings();
    if (!lib.velr_bind_arrow_ipc) {
      throw new VelrError("loaded Velr runtime does not expose Arrow IPC bind");
    }
    const outErrValue = outPtr();
    check(
      lib.velr_bind_arrow_ipc(this.ptr(), logical, buffer, buffer.byteLength, outErrValue),
      outErrValue
    );
  }

  /**
   * Execute Cypher and return a stream of result tables.
   *
   * Close the returned stream when finished, or use `run()`/`query()` for common
   * one-shot workflows.
   * A timeout covers execution and result iteration. Both can throw `VelrError`.
   */
  exec(cypher: string, options?: QueryOptions): Stream {
    ensureNoNul(cypher, "openCypher");
    const { lib } = getBindings();
    return withQueryOptions(cypher, options, (raw, control) => {
      const outStream = outPtr();
      const outErrValue = outPtr();
      if (!isNullPointer(control)) {
        if (!lib.velr_exec_start_with_control) {
          throw new VelrError("loaded Velr runtime does not support query cancellation or deadlines");
        }
        check(
          lib.velr_exec_start_with_control(this.ptr(), cypher, raw, control, outStream, outErrValue),
          outErrValue
        );
      } else if (raw) {
        if (!lib.velr_exec_start_with_options) {
          throw new VelrError("loaded Velr runtime does not expose velr_exec_start_with_options");
        }
        check(
          lib.velr_exec_start_with_options(this.ptr(), cypher, raw, outStream, outErrValue),
          outErrValue
        );
      } else {
        check(lib.velr_exec_start(this.ptr(), cypher, outStream, outErrValue), outErrValue);
      }
      if (isNullPointer(outStream[0])) throw new VelrError("velr_exec_start returned null stream");
      const stream = new Stream(outStream[0], this);
      this.registerChild(stream);
      return stream;
    });
  }

  /**
   * Execute Cypher and return exactly one result table.
   *
   * Throws when the statement produces no tables or multiple tables.
   * A timeout covers execution and row reads, which can throw `VelrError`.
   * Close the table before its parent connection or transaction closes. Its
   * parent closes any remaining result handles automatically.
   */
  execOne(cypher: string, options?: QueryOptions): Table {
    ensureNoNul(cypher, "openCypher");
    const { lib } = getBindings();
    return withQueryOptions(cypher, options, (raw, control) => {
      const outTable = outPtr();
      const outErrValue = outPtr();
      if (!isNullPointer(control)) {
        if (!lib.velr_exec_one_with_control) {
          throw new VelrError("loaded Velr runtime does not support query cancellation or deadlines");
        }
        check(
          lib.velr_exec_one_with_control(this.ptr(), cypher, raw, control, outTable, outErrValue),
          outErrValue
        );
      } else if (raw) {
        if (!lib.velr_exec_one_with_options) {
          throw new VelrError("loaded Velr runtime does not expose velr_exec_one_with_options");
        }
        check(
          lib.velr_exec_one_with_options(this.ptr(), cypher, raw, outTable, outErrValue),
          outErrValue
        );
      } else {
        check(lib.velr_exec_one(this.ptr(), cypher, outTable, outErrValue), outErrValue);
      }
      if (isNullPointer(outTable[0])) throw new VelrError("velr_exec_one returned null table");
      const table = new Table(outTable[0], this);
      this.registerChild(table);
      return table;
    });
  }

  /**
   * Execute Cypher and discard all result tables.
   *
   * This is the preferred helper for DDL and writes where no rows are needed.
   * Pass `timeoutMs` to set an execution deadline.
   */
  run(cypher: string, options?: QueryOptions): void {
    ensureNoNul(cypher, "openCypher");
    const { lib } = getBindings();
    withQueryOptions(cypher, options, (raw, control) => {
      const outErrValue = outPtr();
      if (!isNullPointer(control)) {
        if (!lib.velr_run_with_control) {
          throw new VelrError("loaded Velr runtime does not support query cancellation or deadlines");
        }
        check(lib.velr_run_with_control(this.ptr(), cypher, raw, control, outErrValue), outErrValue);
      } else if (raw) {
        check(lib.velr_run_with_options(this.ptr(), cypher, raw, outErrValue), outErrValue);
      } else {
        check(lib.velr_run(this.ptr(), cypher, outErrValue), outErrValue);
      }
    });
  }

  /** Alias for `run()`. */
  execute(cypher: string, options?: QueryOptions): void {
    this.run(cypher, options);
  }

  /**
   * Run a function inside a transaction.
   *
   * The transaction commits when `fn` returns successfully and rolls back when
   * `fn` throws, unless the callback has already committed or rolled back.
   * An async callback or a returned thenable throws `VelrTypeError`.
   * Use `VelrWorker.transaction()` for asynchronous callbacks. The return value
   * of `fn` is returned unchanged; transaction failures throw `VelrError`.
   * Consume and close result handles before the callback ends; copied cells,
   * objects, and explain snapshots can outlive it. Only one transaction may be
   * active on a connection. Use the supplied transaction until it finishes;
   * use a separate connection for independent work. A writable transaction
   * reserves the writer slot; use a transaction on a separate read-only
   * connection for a snapshot while another connection writes.
   * Callback errors propagate unless rollback cleanup itself throws.
   */
  transaction<T>(fn: (tx: VelrTx) => T): T {
    const asyncMessage = "transaction() requires a synchronous callback; use VelrWorker.transaction() for asynchronous work";
    if (types.isAsyncFunction(fn)) throw new VelrTypeError(asyncMessage);
    const tx = this.beginTx();
    let committed = false;
    try {
      const result = fn(tx);
      requireSynchronousResult(result, asyncMessage);
      if (!tx.closed) tx.commit();
      committed = true;
      return result;
    } finally {
      if (!committed && !tx.closed) {
        tx.rollback();
      }
    }
  }

  /**
   * Execute Cypher and convert the single result table into objects.
   *
   * Column names become object keys and cell conversion follows `Cell.asJs()`.
   * Use unique result aliases; Cypher rejects duplicate result column names.
   * The generic `T` is a caller assertion, without runtime shape validation.
   * Collects all rows in memory and closes the table on success or failure.
   * A timeout covers execution and collection; errors throw `VelrError`.
   */
  query<T extends Record<string, unknown> = Record<string, unknown>>(
    cypher: string,
    options?: QueryOptions & CellAsJsOptions
  ): T[] {
    const table = this.execOne(cypher, options);
    try {
      return table.toObjects<T>(options);
    } finally {
      table.close();
    }
  }

  /**
   * Return plan diagnostics using `EXPLAIN`.
   *
   * Accepts query text only, without parameter bindings or query options.
   * Keep this connection and the returned trace open while reading it; closing
   * either invalidates the trace. Close the trace when finished. Its copied
   * `snapshot()` and `toCompactString()` results survive handle closure.
   * Invalid query text or runtime failures throw `VelrError`, invalid host
   * arguments throw `VelrTypeError`, and a closed connection throws `VelrStateError`.
   */
  explain(cypher: string): ExplainTrace {
    ensureNoNul(cypher, "openCypher");
    const outTrace = outPtr();
    const outErrValue = outPtr();
    check(getBindings().lib.velr_explain(this.ptr(), cypher, outTrace, outErrValue), outErrValue);
    return this.adoptTrace(outTrace[0], "velr_explain");
  }

  /**
   * Return plan diagnostics using `EXPLAIN ANALYZE`.
   *
   * Accepts query text only, without parameter bindings or query options.
   * Planning may evaluate intermediate steps in a rollback scope. Graph
   * changes do not persist. The trace has no actual row counts or execution
   * timings. Keep this connection and the trace open while
   * reading it, then close the trace. Copied snapshots and strings survive
   * closure; the live trace does not. Query/runtime failures throw `VelrError`,
   * invalid host arguments throw `VelrTypeError`, and a closed connection
   * throws `VelrStateError`.
   */
  explainAnalyze(cypher: string): ExplainTrace {
    ensureNoNul(cypher, "openCypher");
    const outTrace = outPtr();
    const outErrValue = outPtr();
    check(
      getBindings().lib.velr_explain_analyze(this.ptr(), cypher, outTrace, outErrValue),
      outErrValue
    );
    return this.adoptTrace(outTrace[0], "velr_explain_analyze");
  }

  /**
   * Start the connection's single explicit transaction.
   *
   * Use its execution methods until it finishes. A writable transaction reserves
   * the writer slot when started. For a snapshot while another connection writes,
   * use a separate read-only connection and begin its transaction there.
   * Close result handles before `commit()` or `rollback()`, which consume the
   * transaction and close remaining children. `close()` rolls back uncommitted
   * work. Keep this connection open until finalization. An already-active
   * transaction or begin failure throws `VelrError`; a closed connection throws
   * `VelrStateError`. Use savepoints for nested scopes.
   */
  beginTx(): VelrTx {
    const outTx = outPtr();
    const outErrValue = outPtr();
    check(getBindings().lib.velr_tx_begin(this.ptr(), outTx, outErrValue), outErrValue);
    if (isNullPointer(outTx[0])) throw new VelrError("velr_tx_begin returned null transaction");
    const tx = new VelrTx(outTx[0], this);
    this.registerChild(tx);
    return tx;
  }

  /**
   * Close this connection and all open child handles.
   *
   * Calling `close()` more than once is safe.
   */
  close(): void {
    const ptr = this.#ptr;
    if (isNullPointer(ptr)) return;
    closeChildren(this.#children);
    this.#ptr = null;
    getBindings().lib.velr_close(ptr);
    for (const callback of this.#vectorCallbacks.values()) {
      unregisterVectorCallback(callback);
    }
    this.#vectorCallbacks.clear();
  }

  /** Dispose hook for JavaScript explicit resource management. */
  [Symbol.dispose](): void {
    this.close();
  }

  private ptr(): NativePointer {
    return requireOpen(this.#ptr, "Velr connection");
  }

  private adoptTrace(ptr: NativePointer, source: string): ExplainTrace {
    if (isNullPointer(ptr)) throw new VelrError(`${source} returned null explain trace`);
    const trace = new ExplainTrace(ptr, this);
    this.registerChild(trace);
    return trace;
  }
}

/**
 * Synchronous stream of result tables returned by `Velr.exec()`.
 *
 * Most Cypher statements return one table, but multi-statement execution may
 * produce more. Close the stream to release native resources.
 */
export class Stream implements ChildHandle, Iterable<Table> {
  #ptr: NativePointer;
  #children = new Set<ChildHandle>();

  /** @internal Streams are created by `Velr.exec()`. */
  constructor(ptr: NativePointer, private parent: ParentHandle) {
    this.#ptr = ptr;
  }

  /**
   * Return the next result table, or `null` when the stream is exhausted.
   * Throws `VelrError` if query execution fails while advancing the stream.
   */
  nextTable(): Table | null {
    const outTable = outPtr();
    const outHas = outInt();
    const outErrValue = outPtr();
    check(
      getBindings().lib.velr_stream_next_table(this.ptr(), outTable, outHas, outErrValue),
      outErrValue
    );
    if (outHas[0] === 0) return null;
    if (isNullPointer(outTable[0])) throw new VelrError("stream returned a null table");
    const table = new Table(outTable[0], this);
    this.registerChild(table);
    return table;
  }

  /** Iterate over result tables until the stream is exhausted. */
  *[Symbol.iterator](): Iterator<Table> {
    for (;;) {
      const table = this.nextTable();
      if (!table) return;
      yield table;
    }
  }

  /** @internal Register a child table owned by this stream. */
  registerChild(child: ChildHandle): void {
    this.#children.add(child);
  }

  /** @internal Unregister a child table owned by this stream. */
  unregisterChild(child: ChildHandle): void {
    this.#children.delete(child);
  }

  /** Close this stream and any tables still owned by it. */
  close(): void {
    const ptr = this.#ptr;
    if (isNullPointer(ptr)) return;
    closeChildren(this.#children);
    this.#ptr = null;
    getBindings().lib.velr_exec_close(ptr);
    this.parent.unregisterChild(this);
  }

  /** Dispose hook for JavaScript explicit resource management. */
  [Symbol.dispose](): void {
    this.close();
  }

  private ptr(): NativePointer {
    return requireOpen(this.#ptr, "Velr stream");
  }
}

/**
 * One result table returned by a query.
 *
 * A table exposes column metadata, row cursors, eager collection helpers, and
 * Arrow IPC export. Close it when finished. Tables from `exec()` require the
 * producing stream to remain open; tables from `execOne()` require their
 * connection or transaction to remain open. Closing any parent invalidates
 * its child handles. Copied `Cell` and JavaScript values remain usable.
 */
export class Table implements ChildHandle {
  #ptr: NativePointer;
  #children = new Set<ChildHandle>();
  #columnNames: string[] | null = null;

  /** @internal Tables are created by query execution APIs. */
  constructor(ptr: NativePointer, private parent: ParentHandle) {
    this.#ptr = ptr;
  }

  /** Return the number of columns in this table. */
  columnCount(): number {
    return sizeToNumber(getBindings().lib.velr_table_column_count(this.ptr()), "column count");
  }

  /** Return column names in result order. */
  columnNames(): readonly string[] {
    if (this.#columnNames) return this.#columnNames;
    const names: string[] = [];
    const count = this.columnCount();
    const { lib } = getBindings();
    for (let i = 0; i < count; i += 1) {
      const outName = outPtr();
      const outLen = outInt();
      checkNoErr(lib.velr_table_column_name(this.ptr(), i, outName, outLen), "column name");
      names.push(pointerToBuffer(outName[0], outLen[0], "column name").toString("utf8"));
    }
    this.#columnNames = names;
    return names;
  }

  /**
   * Open a row cursor; keep this table and its parents open until the cursor
   * closes. Close the cursor on success, error, or early exit. Fetching can
   * throw `VelrError`; returned cells own their bytes and remain usable.
   */
  rows(): Rows {
    const outRows = outPtr();
    const outErrValue = outPtr();
    check(getBindings().lib.velr_table_rows_open(this.ptr(), outRows, outErrValue), outErrValue);
    if (isNullPointer(outRows[0])) throw new VelrError("velr_table_rows_open returned null rows");
    const rows = new Rows(outRows[0], this.columnCount(), this);
    this.registerChild(rows);
    return rows;
  }

  /**
   * Visit every row in order with `fn(row, zeroBasedIndex)`.
   *
   * The callback runs synchronously; returned promises are not awaited. Use
   * the worker API when each callback must finish asynchronous work before
   * visiting the next row. A thrown callback error stops iteration and
   * propagates; fetch errors can also throw `VelrError`. The temporary cursor
   * always closes, while the caller still owns the table. Copied cells remain
   * usable after iteration and handle closure.
   */
  forEachRow(fn: (row: readonly Cell[], index: number) => void): void {
    const rows = this.rows();
    try {
      let index = 0;
      for (const row of rows) {
        fn(row, index);
        index += 1;
      }
    } finally {
      rows.close();
    }
  }

  /**
   * Collect all rows into an array.
   *
   * Without a mapper, each row is returned as a fresh `Cell[]`. `map` receives
   * the row cells and a zero-based index and returns one output per row. It
   * runs synchronously: returned promises become array entries and are not
   * awaited. The worker API awaits asynchronous mappers. A thrown mapper
   * error stops collection and propagates; fetching can throw `VelrError`.
   * Collects all output in memory and always closes the temporary cursor;
   * the caller still owns the table. Returned cells and copied values survive
   * closing the table or its parents.
   */
  collect<T = Cell[]>(map?: RowMapper<T>): T[] {
    const out: T[] = [];
    this.forEachRow((row, index) => {
      out.push(map ? map(row, index) : ([...row] as T));
    });
    return out;
  }

  /**
   * Convert all rows into objects keyed by column name.
   *
   * Cell values follow `Cell.asJs(options)`. Use unique result aliases;
   * Cypher rejects duplicate result column names. The generic `T` does
   * not validate result shapes. All rows are collected in memory. Fetch and
   * conversion failures propagate; the temporary cursor always closes.
   */
  toObjects<T extends Record<string, unknown> = Record<string, unknown>>(
    options: CellAsJsOptions = {}
  ): T[] {
    const names = this.columnNames();
    return this.collect((row) => {
      const object: Record<string, unknown> = {};
      row.forEach((cell, index) => {
        object[names[index] ?? String(index)] = cell.asJs(options);
      });
      return object as T;
    });
  }

  /**
   * Export this table as an owned Arrow IPC file/Feather v2 `Buffer`.
   *
   * The buffer remains usable after this table and its parents close. No
   * Apache Arrow JavaScript dependency is needed for this method. Export can
   * materialize the entire result and allocate memory proportional to its size.
   *
   * Column types are inferred for this result: numeric columns may be integers
   * or floating-point, and incompatible mixed kinds become strings. Cypher
   * lists, maps, nodes, relationships, and paths become JSON strings in UTF-8
   * columns, rather than nested Arrow arrays. Nulls remain null; empty/all-null
   * columns use UTF-8 strings. Inspect the exported schema before assuming a dtype.
   *
   * Throws `VelrError` for a closed table, unavailable runtime support, or a
   * row-read, conversion, or export failure.
   */
  toArrowIpc(): Buffer {
    const { lib } = getBindings();
    if (!lib.velr_table_ipc_file_malloc) {
      throw new VelrError("loaded Velr runtime does not expose Arrow IPC export");
    }
    const outPtrValue = outPtr();
    const outLen = outInt();
    const outErrValue = outPtr();
    check(lib.velr_table_ipc_file_malloc(this.ptr(), outPtrValue, outLen, outErrValue), outErrValue);
    try {
      return pointerToBuffer(outPtrValue[0], outLen[0], "Arrow IPC buffer");
    } finally {
      if (!isNullPointer(outPtrValue[0])) {
        lib.velr_free(outPtrValue[0], outLen[0]);
      }
    }
  }

  /**
   * Convert this table to an Apache Arrow table.
   *
   * Requires the optional `apache-arrow` peer dependency. Uses the schema and
   * structured-value conversion described by `toArrowIpc()`. Keep this table
   * and its parents open until the promise resolves; the returned Arrow table
   * then owns its data independently. The promise rejects on a missing peer
   * dependency, incompatible Arrow API, or result export/conversion failure.
   */
  async toArrowTable(): Promise<unknown> {
    const arrow = await import("apache-arrow");
    const tableFromIPC = (arrow as any).tableFromIPC;
    if (typeof tableFromIPC !== "function") {
      throw new VelrError("installed apache-arrow package does not expose tableFromIPC()");
    }
    return tableFromIPC(this.toArrowIpc());
  }

  /** @internal Register a row cursor owned by this table. */
  registerChild(child: ChildHandle): void {
    this.#children.add(child);
  }

  /** @internal Unregister a row cursor owned by this table. */
  unregisterChild(child: ChildHandle): void {
    this.#children.delete(child);
  }

  /** Close this table and any open row cursors. */
  close(): void {
    const ptr = this.#ptr;
    if (isNullPointer(ptr)) return;
    closeChildren(this.#children);
    this.#ptr = null;
    getBindings().lib.velr_table_close(ptr);
    this.parent.unregisterChild(this);
  }

  /** Dispose hook for JavaScript explicit resource management. */
  [Symbol.dispose](): void {
    this.close();
  }

  /** @internal Move this table to a different owning handle. */
  reparent(parent: ParentHandle): void {
    this.parent.unregisterChild(this);
    this.parent = parent;
  }

  private ptr(): NativePointer {
    return requireOpen(this.#ptr, "Velr table");
  }
}

/**
 * Streaming row cursor for a `Table`.
 *
 * Use `Table.collect()` or `Table.toObjects()` when eager collection is more
 * convenient.
 */
export class Rows implements ChildHandle, Iterable<Cell[]> {
  #ptr: NativePointer;
  #buffer: Buffer;

  /** @internal Row cursors are created by `Table.rows()`. */
  constructor(
    ptr: NativePointer,
    private readonly columnCountValue: number,
    private readonly parent: ParentHandle
  ) {
    this.#ptr = ptr;
    this.#buffer = Buffer.alloc(getBindings().cellSize * columnCountValue);
  }

  /**
   * Return the next row, or `null` when the cursor is exhausted.
   * Throws `VelrError` if query execution fails while fetching the row.
   */
  next(): Cell[] | null {
    const outWritten = outInt();
    const outErrValue = outPtr();
    const rc = getBindings().lib.velr_rows_next(
      this.ptr(),
      this.#buffer,
      this.columnCountValue,
      outWritten,
      outErrValue
    );
    if (rc === 0) return null;
    if (rc < 0) check(rc, outErrValue, "rows_next");
    const written = sizeToNumber(outWritten[0], "row cell count");
    const cells: Cell[] = [];
    for (let i = 0; i < written; i += 1) {
      cells.push(Cell.fromRaw(decodeCellAt(this.#buffer, i)));
    }
    return cells;
  }

  /** Iterate over rows until the cursor is exhausted. */
  *[Symbol.iterator](): Iterator<Cell[]> {
    for (;;) {
      const row = this.next();
      if (!row) return;
      yield row;
    }
  }

  /** Close this row cursor. Calling `close()` more than once is safe. */
  close(): void {
    const ptr = this.#ptr;
    if (isNullPointer(ptr)) return;
    this.#ptr = null;
    getBindings().lib.velr_rows_close(ptr);
    this.parent.unregisterChild(this);
  }

  /** Dispose hook for JavaScript explicit resource management. */
  [Symbol.dispose](): void {
    this.close();
  }

  private ptr(): NativePointer {
    return requireOpen(this.#ptr, "Velr rows");
  }
}

/**
 * Explain or explain-analyze trace returned by Velr.
 *
 * Keep this trace and its owning connection or transaction open while reading
 * it, on the same thread. Closing either parent or trace invalidates the live
 * trace; subsequent reads throw `VelrStateError`. Close the trace explicitly.
 * Indexed methods read individual entries; `snapshot()` copies the whole trace
 * into plain JavaScript objects. Copied snapshots, metadata, and compact strings
 * remain valid after handle closure. Runtime/read failures throw `VelrError`.
 * Explain output is diagnostic text/data and may change between releases.
 */
export class ExplainTrace implements ChildHandle {
  #ptr: NativePointer;

  /** @internal Explain traces are created by `explain()` and `explainAnalyze()`. */
  constructor(ptr: NativePointer, private readonly parent: ParentHandle) {
    this.#ptr = ptr;
  }

  /** Return the number of plans in this trace. */
  planCount(): number {
    return sizeToNumber(
      getBindings().lib.velr_explain_trace_plan_count(this.ptr()),
      "explain plan count"
    );
  }

  /** Return metadata for a plan by zero-based plan index. */
  planMeta(planIdx: number): ExplainPlanMeta {
    const raw: ExplainPlanMetaRaw = {};
    checkNoErr(
      getBindings().lib.velr_explain_trace_plan_meta(this.ptr(), explainIndex(planIdx, "plan index"), raw),
      "explain plan metadata"
    );
    return {
      planId: strViewToString(raw.plan_id, "explain plan id"),
      cypher: strViewToString(raw.cypher, "explain plan Cypher"),
      stepCount: sizeToNumber(raw.step_count, "explain step count")
    };
  }

  /** Return the number of steps in a plan. */
  stepCount(planIdx: number): number {
    return sizeToNumber(
      getBindings().lib.velr_explain_trace_step_count(this.ptr(), explainIndex(planIdx, "plan index")),
      "explain step count"
    );
  }

  /** Return metadata for a step by zero-based plan and step indexes. */
  stepMeta(planIdx: number, stepIdx: number): ExplainStepMeta {
    const raw: ExplainStepMetaRaw = {};
    checkNoErr(
      getBindings().lib.velr_explain_trace_step_meta(
        this.ptr(), explainIndex(planIdx, "plan index"), explainIndex(stepIdx, "step index"), raw
      ),
      "explain step metadata"
    );
    return {
      stepNo: sizeToNumber(raw.step_no, "explain step number"),
      groupId: strViewToString(raw.group_id, "explain group id"),
      opIndex: strViewToString(raw.op_index, "explain op index"),
      phase: strViewToString(raw.phase, "explain phase"),
      title: strViewToString(raw.title, "explain title"),
      source: strViewToString(raw.source, "explain source"),
      note: optStrViewToString(raw.note, "explain note"),
      statementCount: sizeToNumber(raw.statement_count, "explain statement count")
    };
  }

  /** Return the number of SQL statements attached to a step. */
  statementCount(planIdx: number, stepIdx: number): number {
    return sizeToNumber(
      getBindings().lib.velr_explain_trace_statement_count(
        this.ptr(), explainIndex(planIdx, "plan index"), explainIndex(stepIdx, "step index")
      ),
      "explain statement count"
    );
  }

  /** Return metadata for a SQL statement by zero-based indexes. */
  statementMeta(planIdx: number, stepIdx: number, stmtIdx: number): ExplainStatementMeta {
    const raw: ExplainStatementMetaRaw = {};
    checkNoErr(
      getBindings().lib.velr_explain_trace_statement_meta(
        this.ptr(),
        explainIndex(planIdx, "plan index"),
        explainIndex(stepIdx, "step index"),
        explainIndex(stmtIdx, "statement index"),
        raw
      ),
      "explain statement metadata"
    );
    return {
      stmtId: strViewToString(raw.stmt_id, "explain statement id"),
      kind: strViewToString(raw.kind, "explain statement kind"),
      sql: strViewToString(raw.sql, "explain SQL"),
      note: optStrViewToString(raw.note, "explain statement note"),
      sqlitePlanCount: sizeToNumber(raw.sqlite_plan_count, "sqlite plan count")
    };
  }

  /** Return one SQLite plan-detail row for a SQL statement. */
  sqlitePlanDetail(planIdx: number, stepIdx: number, stmtIdx: number, detailIdx: number): string {
    const raw = { ptr: null, len: 0 };
    checkNoErr(
      getBindings().lib.velr_explain_trace_sqlite_plan_detail(
        this.ptr(),
        explainIndex(planIdx, "plan index"),
        explainIndex(stepIdx, "step index"),
        explainIndex(stmtIdx, "statement index"),
        explainIndex(detailIdx, "detail index"),
        raw
      ),
      "sqlite plan detail"
    );
    return strViewToString(raw, "sqlite plan detail");
  }

  /** Copy the full trace into plain JavaScript objects. */
  snapshot(): ExplainPlan[] {
    const plans: ExplainPlan[] = [];
    for (let planIdx = 0; planIdx < this.planCount(); planIdx += 1) {
      const planMeta = this.planMeta(planIdx);
      const steps: ExplainStep[] = [];
      for (let stepIdx = 0; stepIdx < this.stepCount(planIdx); stepIdx += 1) {
        const stepMeta = this.stepMeta(planIdx, stepIdx);
        const statements: ExplainStatement[] = [];
        for (
          let stmtIdx = 0;
          stmtIdx < this.statementCount(planIdx, stepIdx);
          stmtIdx += 1
        ) {
          const stmtMeta = this.statementMeta(planIdx, stepIdx, stmtIdx);
          const sqlitePlan: string[] = [];
          for (let detailIdx = 0; detailIdx < stmtMeta.sqlitePlanCount; detailIdx += 1) {
            sqlitePlan.push(this.sqlitePlanDetail(planIdx, stepIdx, stmtIdx, detailIdx));
          }
          statements.push({ ...stmtMeta, sqlitePlan });
        }
        steps.push({ ...stepMeta, statements });
      }
      plans.push({ ...planMeta, steps });
    }
    return plans;
  }

  /** Render the trace using Velr's compact human-readable format. */
  toCompactString(): string {
    const { lib } = getBindings();
    if (!lib.velr_explain_trace_compact_malloc) {
      throw new VelrError("loaded Velr runtime does not expose explain compact rendering");
    }
    const outBuffer = outPtr();
    const outLen = outInt();
    const outErrValue = outPtr();
    check(
      lib.velr_explain_trace_compact_malloc(this.ptr(), outBuffer, outLen, outErrValue),
      outErrValue
    );
    try {
      return pointerToBuffer(outBuffer[0], outLen[0], "compact explain trace").toString("utf8");
    } finally {
      if (!isNullPointer(outBuffer[0])) lib.velr_free(outBuffer[0], outLen[0]);
    }
  }

  /** Close this explain trace. Calling `close()` more than once is safe. */
  close(): void {
    const ptr = this.#ptr;
    if (isNullPointer(ptr)) return;
    this.#ptr = null;
    getBindings().lib.velr_explain_trace_close(ptr);
    this.parent.unregisterChild(this);
  }

  /** Dispose hook for JavaScript explicit resource management. */
  [Symbol.dispose](): void {
    this.close();
  }

  private ptr(): NativePointer {
    return requireOpen(this.#ptr, "Velr explain trace");
  }
}

/**
 * Explicit synchronous transaction.
 *
 * Create transactions with `Velr.beginTx()` or `Velr.transaction()`. A
 * transaction must be committed, rolled back, or closed.
 */
export class VelrTx implements ParentHandle, ChildHandle {
  #ptr: NativePointer;
  #children = new Set<ChildHandle>();
  #namedSavepoints: NamedSavepointEntry[] = [];

  /** @internal Transactions are created by `Velr.beginTx()`. */
  constructor(ptr: NativePointer, private readonly parent: ParentHandle) {
    this.#ptr = ptr;
  }

  /** @internal Register a child handle owned by this transaction. */
  registerChild(child: ChildHandle): void {
    this.#children.add(child);
  }

  /** @internal Unregister a child handle owned by this transaction. */
  unregisterChild(child: ChildHandle): void {
    this.#children.delete(child);
  }

  /** Whether this transaction has already ended. */
  get closed(): boolean {
    return isNullPointer(this.#ptr);
  }

  /**
   * Execute Cypher inside this transaction and return a stream of result tables.
   * A timeout covers execution and result fetching. Close the stream when finished.
   */
  exec(cypher: string, options?: QueryOptions): StreamTx {
    ensureNoNul(cypher, "openCypher");
    const { lib } = getBindings();
    return withQueryOptions(cypher, options, (raw, control) => {
      const outStream = outPtr();
      const outErrValue = outPtr();
      if (!isNullPointer(control)) {
        if (!lib.velr_tx_exec_start_with_control) {
          throw new VelrError("loaded Velr runtime does not support query cancellation or deadlines");
        }
        check(
          lib.velr_tx_exec_start_with_control(this.ptr(), cypher, raw, control, outStream, outErrValue),
          outErrValue
        );
      } else if (raw) {
        if (!lib.velr_tx_exec_start_with_options) {
          throw new VelrError("loaded Velr runtime does not expose velr_tx_exec_start_with_options");
        }
        check(
          lib.velr_tx_exec_start_with_options(this.ptr(), cypher, raw, outStream, outErrValue),
          outErrValue
        );
      } else {
        check(lib.velr_tx_exec_start(this.ptr(), cypher, outStream, outErrValue), outErrValue);
      }
      if (isNullPointer(outStream[0])) {
        throw new VelrError("velr_tx_exec_start returned null stream");
      }
      const stream = new StreamTx(outStream[0], this);
      this.registerChild(stream);
      return stream;
    });
  }

  /**
   * Execute Cypher inside this transaction and return exactly one result table.
   *
   * Throws when the statement produces no tables or multiple tables.
   * A timeout covers execution and row reads, which can throw `VelrError`.
   * Close the table before its parent connection or transaction closes. Its
   * parent closes any remaining result handles automatically.
   */
  execOne(cypher: string, options?: QueryOptions): Table {
    const stream = this.exec(cypher, options);
    let table: Table | null = null;
    try {
      table = stream.nextTable();
      if (!table) throw new VelrError("query produced no result tables");
      stream.unregisterChild(table);
      table.reparent(this);
      this.registerChild(table);

      const extra = stream.nextTable();
      if (extra) {
        extra.close();
        table.close();
        throw new VelrError("query produced multiple tables; use exec() to stream them");
      }
      stream.close();
      return table;
    } catch (err) {
      stream.close();
      if (table) table.close();
      throw err;
    }
  }

  /** Execute Cypher inside this transaction and discard all result tables. Supports deadlines. */
  run(cypher: string, options?: QueryOptions): void {
    ensureNoNul(cypher, "openCypher");
    const { lib } = getBindings();
    withQueryOptions(cypher, options, (raw, control) => {
      const outErrValue = outPtr();
      if (!isNullPointer(control)) {
        if (!lib.velr_tx_run_with_control) {
          throw new VelrError("loaded Velr runtime does not support query cancellation or deadlines");
        }
        check(lib.velr_tx_run_with_control(this.ptr(), cypher, raw, control, outErrValue), outErrValue);
      } else if (raw) {
        check(lib.velr_tx_run_with_options(this.ptr(), cypher, raw, outErrValue), outErrValue);
      } else {
        check(lib.velr_tx_run(this.ptr(), cypher, outErrValue), outErrValue);
      }
    });
  }

  /** Alias for `run()`. */
  execute(cypher: string, options?: QueryOptions): void {
    this.run(cypher, options);
  }

  /**
   * Bind an Arrow IPC file/Feather v2 payload for use inside this transaction.
   *
   * The binding follows transaction visibility and disappears when the
   * transaction ends.
   */
  bindArrowIpc(logical: string, ipcBytes: Buffer | Uint8Array): void {
    ensureNoNul(logical, "logical table name");
    const buffer = arrowIpcBuffer(ipcBytes);
    const { lib } = getBindings();
    if (!lib.velr_tx_bind_arrow_ipc) {
      throw new VelrError("loaded Velr runtime does not expose transaction Arrow IPC bind");
    }
    const outErrValue = outPtr();
    check(
      lib.velr_tx_bind_arrow_ipc(this.ptr(), logical, buffer, buffer.byteLength, outErrValue),
      outErrValue
    );
  }

  /**
   * Execute Cypher inside this transaction and convert one result table into objects.
   * A timeout covers execution and collection.
   */
  query<T extends Record<string, unknown> = Record<string, unknown>>(
    cypher: string,
    options?: QueryOptions & CellAsJsOptions
  ): T[] {
    const table = this.execOne(cypher, options);
    try {
      return table.toObjects<T>(options);
    } finally {
      table.close();
    }
  }

  /**
   * Return plan diagnostics using `EXPLAIN` inside this transaction.
   *
   * Parameter bindings and query options are not accepted. The returned trace
   * requires this transaction and its connection to stay open; close it before
   * finalizing the transaction. Copied snapshots and compact strings remain
   * usable afterward. Query/runtime failures throw `VelrError`, invalid host
   * arguments throw `VelrTypeError`, and a closed transaction throws `VelrStateError`.
   */
  explain(cypher: string): ExplainTrace {
    ensureNoNul(cypher, "openCypher");
    const outTrace = outPtr();
    const outErrValue = outPtr();
    check(getBindings().lib.velr_tx_explain(this.ptr(), cypher, outTrace, outErrValue), outErrValue);
    return this.adoptTrace(outTrace[0], "velr_tx_explain");
  }

  /**
   * Return plan diagnostics using `EXPLAIN ANALYZE` inside this transaction.
   *
   * Planning may evaluate intermediate steps in a rollback scope. Graph
   * changes do not persist. The trace has no actual row counts or execution timings.
   * Parameter bindings and query options are not accepted. Keep this transaction,
   * its connection, and the returned trace open while reading, then close the
   * trace before finalizing the transaction. Copied snapshots and strings survive
   * closure. Query/runtime failures throw `VelrError`, invalid host arguments
   * throw `VelrTypeError`, and a closed transaction throws `VelrStateError`.
   */
  explainAnalyze(cypher: string): ExplainTrace {
    ensureNoNul(cypher, "openCypher");
    const outTrace = outPtr();
    const outErrValue = outPtr();
    check(
      getBindings().lib.velr_tx_explain_analyze(this.ptr(), cypher, outTrace, outErrValue),
      outErrValue
    );
    return this.adoptTrace(outTrace[0], "velr_tx_explain_analyze");
  }

  /** Create an anonymous savepoint. */
  savepoint(): Savepoint {
    const outSavepoint = outPtr();
    const outErrValue = outPtr();
    check(getBindings().lib.velr_tx_savepoint(this.ptr(), outSavepoint, outErrValue), outErrValue);
    if (isNullPointer(outSavepoint[0])) throw new VelrError("velr_tx_savepoint returned null");
    const savepoint = new Savepoint(outSavepoint[0], this);
    this.registerChild(savepoint);
    return savepoint;
  }

  /**
   * Run a function inside an anonymous savepoint.
   *
   * The savepoint is released when `fn` returns successfully and rolled back
   * when `fn` throws, unless the callback already consumed it. Return values
   * are passed through. Async callbacks throw `VelrTypeError` before the
   * savepoint opens. If the callback returns a thenable, the helper throws
   * `VelrTypeError` and rolls back an active savepoint. Use the worker API for
   * async callbacks.
   */
  withSavepoint<T>(fn: (savepoint: Savepoint) => T): T {
    return this.#runInSavepoint("withSavepoint()", () => this.savepoint(), fn);
  }

  /**
   * Create a named savepoint.
   *
   * Named savepoints are stack-like: only the newest named savepoint can be
   * released directly. `rollbackTo(name)` retains the named target and removes
   * newer named savepoints.
   */
  savepointNamed(name: string): Savepoint {
    ensureNoNul(name, "savepoint name");
    const entry: NamedSavepointEntry = {
      name,
      ptr: this.#createNamedRuntimeSavepoint(name),
      active: true
    };
    this.#namedSavepoints.push(entry);
    const savepoint = new Savepoint(null, this, {
      name,
      isActive: () => entry.active && !isNullPointer(entry.ptr),
      release: () => this.#releaseNamedEntry(entry),
      rollback: () => this.#rollbackNamedEntry(entry, true)
    });
    this.registerChild(savepoint);
    return savepoint;
  }

  /**
   * Run a function inside a named savepoint.
   *
   * The savepoint is released on success and rolled back on failure, unless the
   * callback already consumed it. Async callbacks throw `VelrTypeError`
   * before the savepoint opens. If the callback returns a thenable, the helper
   * throws `VelrTypeError` and rolls back an active savepoint. Use the worker
   * API for async callbacks.
   */
  withSavepointNamed<T>(name: string, fn: (savepoint: Savepoint) => T): T {
    return this.#runInSavepoint("withSavepointNamed()", () => this.savepointNamed(name), fn);
  }

  #runInSavepoint<T>(
    method: string,
    open: () => Savepoint,
    fn: (savepoint: Savepoint) => T
  ): T {
    const asyncMessage = `${method} requires a synchronous callback. Use VelrWorker for asynchronous work.`;
    if (types.isAsyncFunction(fn)) throw new VelrTypeError(asyncMessage);
    const savepoint = open();
    let completed = false;
    try {
      const result = fn(savepoint);
      requireSynchronousResult(result, asyncMessage);
      if (!savepoint.closed) savepoint.release();
      completed = true;
      return result;
    } finally {
      if (!completed && !savepoint.closed) savepoint.rollback();
    }
  }

  /**
   * Roll back to a named savepoint and keep that savepoint active.
   *
   * Newer named savepoints are invalidated.
   */
  rollbackTo(name: string): void {
    ensureNoNul(name, "savepoint name");
    const idx = this.#findNamedIndex(name);
    if (idx < 0) throw new VelrStateError(`no such savepoint '${name}'`, { detail: "UnknownSavepoint" });
    this.#rollbackNamedEntry(this.#namedSavepoints[idx]!, false);
  }

  /** Release the newest active named savepoint with `name`. */
  releaseSavepoint(name: string): void {
    ensureNoNul(name, "savepoint name");
    const idx = this.#findNamedIndex(name);
    if (idx < 0) throw new VelrStateError(`no such savepoint '${name}'`, { detail: "UnknownSavepoint" });
    this.#releaseNamedEntry(this.#namedSavepoints[idx]!);
  }

  /** Commit the transaction and close all child handles. */
  commit(): void {
    const ptr = this.ptr();
    closeChildren(this.#children);
    this.#releaseNamedSavepointsForCommit();
    this.#ptr = null;
    try {
      const outErrValue = outPtr();
      check(getBindings().lib.velr_tx_commit(ptr, outErrValue), outErrValue);
    } finally {
      this.#invalidateNamedSavepoints();
      this.parent.unregisterChild(this);
    }
  }

  /** Roll back the transaction and close all child handles. */
  rollback(): void {
    const ptr = this.ptr();
    closeChildren(this.#children);
    this.#ptr = null;
    try {
      const outErrValue = outPtr();
      check(getBindings().lib.velr_tx_rollback(ptr, outErrValue), outErrValue);
    } finally {
      this.#invalidateNamedSavepoints();
      this.parent.unregisterChild(this);
    }
  }

  /**
   * Close the transaction without committing.
   *
   * This releases the native transaction handle. Prefer `rollback()` when you
   * want rollback errors to be surfaced.
   */
  close(): void {
    const ptr = this.#ptr;
    if (isNullPointer(ptr)) return;
    closeChildren(this.#children);
    this.#ptr = null;
    try {
      getBindings().lib.velr_tx_close(ptr);
    } finally {
      this.#invalidateNamedSavepoints();
      this.parent.unregisterChild(this);
    }
  }

  /** Dispose hook for JavaScript explicit resource management. */
  [Symbol.dispose](): void {
    this.close();
  }

  private ptr(): NativePointer {
    return requireOpen(this.#ptr, "Velr transaction");
  }

  #createNamedRuntimeSavepoint(name: string): NativePointer {
    const { lib } = getBindings();
    if (!lib.velr_tx_savepoint_named) {
      throw new VelrError("loaded Velr runtime does not expose velr_tx_savepoint_named");
    }
    const outSavepoint = outPtr();
    const outErrValue = outPtr();
    check(lib.velr_tx_savepoint_named(this.ptr(), name, outSavepoint, outErrValue), outErrValue);
    if (isNullPointer(outSavepoint[0])) throw new VelrError("velr_tx_savepoint_named returned null");
    return outSavepoint[0];
  }

  #findNamedIndex(name: string): number {
    for (let i = this.#namedSavepoints.length - 1; i >= 0; i -= 1) {
      const entry = this.#namedSavepoints[i]!;
      if (entry.active && entry.name === name) return i;
    }
    return -1;
  }

  #findNamedEntryIndex(wanted: NamedSavepointEntry): number {
    for (let i = this.#namedSavepoints.length - 1; i >= 0; i -= 1) {
      const entry = this.#namedSavepoints[i]!;
      if (entry === wanted && wanted.active) return i;
    }
    return -1;
  }

  #invalidateNamedSavepoints(): void {
    for (const entry of this.#namedSavepoints) {
      entry.active = false;
      entry.ptr = null;
    }
    this.#namedSavepoints = [];
  }

  #pruneNamedAfter(idx: number): void {
    for (const newer of this.#namedSavepoints.slice(idx + 1)) {
      newer.active = false;
      newer.ptr = null;
    }
    this.#namedSavepoints.splice(idx + 1);
  }

  #retainNamedTargetAfterRollback(idx: number): void {
    const entry = this.#namedSavepoints[idx]!;
    try {
      entry.ptr = this.#createNamedRuntimeSavepoint(entry.name);
      entry.active = true;
    } catch (err) {
      entry.active = false;
      entry.ptr = null;
      for (const newer of this.#namedSavepoints.slice(idx + 1)) {
        newer.active = false;
        newer.ptr = null;
      }
      this.#namedSavepoints.splice(idx);
      throw nativeError(
        `rollbackTo('${entry.name}') succeeded, but failed to recreate the named savepoint to preserve retained-target semantics: ${
          err instanceof Error ? err.message : String(err)
        }`,
        { cause: err, code: err instanceof VelrError ? err.code : undefined,
          details: err instanceof VelrError ? err.details : undefined }
      );
    }
    this.#pruneNamedAfter(idx);
  }

  #releaseNamedEntry(entry: NamedSavepointEntry): void {
    this.ptr();

    if (!entry.active || isNullPointer(entry.ptr)) {
      throw new VelrStateError(`no such savepoint '${entry.name}'`, { detail: "UnknownSavepoint" });
    }

    const idx = this.#findNamedEntryIndex(entry);
    if (idx < 0) throw new VelrStateError(`no such savepoint '${entry.name}'`, { detail: "UnknownSavepoint" });
    if (idx !== this.#namedSavepoints.length - 1) {
      throw new VelrStateError("named savepoint can only be released from the top of the stack", { detail: "SavepointOrder" });
    }

    const ptr = entry.ptr;
    entry.ptr = null;
    entry.active = false;
    this.#namedSavepoints.pop();

    const outErrValue = outPtr();
    check(getBindings().lib.velr_sp_release(ptr, outErrValue), outErrValue);
  }

  #rollbackNamedEntry(entry: NamedSavepointEntry, releaseTarget: boolean): void {
    this.ptr();

    if (!entry.active || isNullPointer(entry.ptr)) {
      throw new VelrStateError(`no such savepoint '${entry.name}'`, { detail: "UnknownSavepoint" });
    }

    const idx = this.#findNamedEntryIndex(entry);
    if (idx < 0) throw new VelrStateError(`no such savepoint '${entry.name}'`, { detail: "UnknownSavepoint" });

    if (releaseTarget) {
      const ptr = entry.ptr;
      for (const doomed of this.#namedSavepoints.slice(idx)) {
        doomed.active = false;
        doomed.ptr = null;
      }
      this.#namedSavepoints.splice(idx);

      const outErrValue = outPtr();
      check(getBindings().lib.velr_sp_rollback(ptr, outErrValue), outErrValue);
      return;
    }

    const { lib } = getBindings();
    if (!lib.velr_tx_rollback_to) {
      throw new VelrError("loaded Velr runtime does not expose velr_tx_rollback_to");
    }
    const outErrValue = outPtr();
    check(lib.velr_tx_rollback_to(this.ptr(), entry.name, outErrValue), outErrValue);
    this.#retainNamedTargetAfterRollback(idx);
  }

  #releaseNamedSavepointsForCommit(): void {
    while (this.#namedSavepoints.length > 0) {
      const entry = this.#namedSavepoints[this.#namedSavepoints.length - 1]!;
      if (!entry.active || isNullPointer(entry.ptr)) {
        this.#namedSavepoints.pop();
        continue;
      }
      this.#releaseNamedEntry(entry);
    }
  }

  private adoptTrace(ptr: NativePointer, source: string): ExplainTrace {
    if (isNullPointer(ptr)) throw new VelrError(`${source} returned null explain trace`);
    const trace = new ExplainTrace(ptr, this);
    this.registerChild(trace);
    return trace;
  }
}

/**
 * Synchronous stream of result tables returned by `VelrTx.exec()`.
 *
 * Close the stream to release transaction-scoped native resources.
 */
export class StreamTx implements ChildHandle, Iterable<Table>, ParentHandle {
  #ptr: NativePointer;
  #children = new Set<ChildHandle>();

  /** @internal Transaction streams are created by `VelrTx.exec()`. */
  constructor(ptr: NativePointer, private readonly parent: ParentHandle) {
    this.#ptr = ptr;
  }

  /** Return the next transaction result table, or `null` when exhausted. */
  nextTable(): Table | null {
    const outTable = outPtr();
    const outHas = outInt();
    const outErrValue = outPtr();
    check(
      getBindings().lib.velr_stream_tx_next_table(this.ptr(), outTable, outHas, outErrValue),
      outErrValue
    );
    if (outHas[0] === 0) return null;
    if (isNullPointer(outTable[0])) throw new VelrError("transaction stream returned a null table");
    const table = new Table(outTable[0], this);
    this.registerChild(table);
    return table;
  }

  /** Iterate over result tables until the stream is exhausted. */
  *[Symbol.iterator](): Iterator<Table> {
    for (;;) {
      const table = this.nextTable();
      if (!table) return;
      yield table;
    }
  }

  /** @internal Register a child table owned by this stream. */
  registerChild(child: ChildHandle): void {
    this.#children.add(child);
  }

  /** @internal Unregister a child table owned by this stream. */
  unregisterChild(child: ChildHandle): void {
    this.#children.delete(child);
  }

  /** Close this stream and any tables still owned by it. */
  close(): void {
    const ptr = this.#ptr;
    if (isNullPointer(ptr)) return;
    closeChildren(this.#children);
    this.#ptr = null;
    getBindings().lib.velr_exec_tx_close(ptr);
    this.parent.unregisterChild(this);
  }

  /** Dispose hook for JavaScript explicit resource management. */
  [Symbol.dispose](): void {
    this.close();
  }

  private ptr(): NativePointer {
    return requireOpen(this.#ptr, "Velr transaction stream");
  }
}

/**
 * Transaction savepoint handle.
 *
 * Savepoints are created by `VelrTx.savepoint()` or `VelrTx.savepointNamed()`.
 * Release to keep changes after the savepoint, or roll back to undo them.
 */
export class Savepoint implements ChildHandle {
  #ptr: NativePointer;
  #closed = false;
  readonly #named: NamedSavepointController | null;

  /** @internal Savepoints are created by transaction methods. */
  constructor(
    ptr: NativePointer,
    private readonly parent: VelrTx,
    named: NamedSavepointController | null = null
  ) {
    this.#ptr = ptr;
    this.#named = named;
  }

  /** Savepoint name, or `null` for anonymous savepoints. */
  get name(): string | null {
    return this.#named?.name ?? null;
  }

  /** Whether this savepoint has already been released, rolled back, or closed. */
  get closed(): boolean {
    if (this.#named) return this.#closed || !this.#named.isActive();
    return isNullPointer(this.#ptr);
  }

  /** Release this savepoint and keep changes made after it. */
  release(): void {
    if (this.#named) {
      if (this.#closed) throw new VelrStateError("Velr savepoint is closed", { detail: "ClosedSavepoint" });
      this.#named.release();
      this.#closed = true;
      this.parent.unregisterChild(this);
      return;
    }

    const ptr = this.ptr();
    this.#ptr = null;
    const outErrValue = outPtr();
    check(getBindings().lib.velr_sp_release(ptr, outErrValue), outErrValue);
    this.parent.unregisterChild(this);
  }

  /** Roll back changes made after this savepoint and consume the handle. */
  rollback(): void {
    if (this.#named) {
      if (this.#closed) throw new VelrStateError("Velr savepoint is closed", { detail: "ClosedSavepoint" });
      this.#named.rollback();
      this.#closed = true;
      this.parent.unregisterChild(this);
      return;
    }

    const ptr = this.ptr();
    this.#ptr = null;
    const outErrValue = outPtr();
    check(getBindings().lib.velr_sp_rollback(ptr, outErrValue), outErrValue);
    this.parent.unregisterChild(this);
  }

  /**
   * Close this handle; calling it more than once is safe.
   *
   * An active anonymous savepoint rolls back changes after it and releases
   * itself. Closing a named handle leaves its transaction-owned savepoint
   * active; use `releaseSavepoint(name)` or `rollbackTo(name)` on the
   * transaction, or `release()` / `rollback()` before closing the handle.
   */
  close(): void {
    if (this.#named) {
      if (this.#closed) return;
      this.#closed = true;
      this.parent.unregisterChild(this);
      return;
    }

    const ptr = this.#ptr;
    if (isNullPointer(ptr)) return;
    this.#ptr = null;
    getBindings().lib.velr_sp_close(ptr);
    this.parent.unregisterChild(this);
  }

  /** @internal Mark this savepoint as consumed after a parent operation. */
  forgetConsumed(): void {
    this.#ptr = null;
    this.#closed = true;
    this.parent.unregisterChild(this);
  }

  /** Dispose hook for JavaScript explicit resource management. */
  [Symbol.dispose](): void {
    this.close();
  }

  private ptr(): NativePointer {
    return requireOpen(this.#ptr, "Velr savepoint");
  }
}
