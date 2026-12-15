/**
 * Worker-thread async driver for Velr.
 *
 * This module mirrors the root `@velr-ai/velr` driver API while moving native execution
 * onto a Node.js worker thread.
 *
 * @packageDocumentation
 */
import { Worker } from "node:worker_threads";

import { Cell, VelrError, VelrQueryError, VelrStateError, VelrTypeError, type VelrErrorDetails } from "../index.js";
import { detailsFromWire, vectorEmbedderErrorMessage } from "../errors.js";
import { containsUnsupportedParameterValue, invalidQueryOption, isQueryMap } from "../query-arguments.js";
import { createQueryControl } from "../query-control.js";
import type {
  CellAsJsOptions,
  CellType,
  CellValue,
  CreateOptions,
  ExplainPlan,
  ExplainPlanMeta,
  ExplainStatementMeta,
  ExplainStepMeta,
  MigrationReport,
  OpenOptions,
  QueryOptions,
  QueryParams,
  VectorEmbedding,
  VectorEmbeddingInput
} from "../types.js";

/** Options used when spawning a Velr worker thread. */
export interface VelrWorkerOptions {
  /** Additional worker data passed to Node's `Worker` constructor. */
  readonly workerData?: unknown;
}

/** Query options for a worker connection or transaction. */
export interface WorkerQueryOptions extends QueryOptions {
  /**
   * Signal for cancelling execution and subsequent table and row reads.
   * An aborted query rejects with a `VelrError` whose `stopReason` is
   * `"cancelled"`. You can pass a signal together with `timeoutMs`.
   */
  readonly signal?: AbortSignal;
}

/**
 * Vector embedding callback used by `VelrWorker` for embedder-backed indexes.
 *
 * Unlike the direct driver's `VectorEmbedder`, the worker embedder may return a
 * promise because the callback runs on the main thread while database execution
 * happens in the worker.
 * Stored-vector indexes do not call this callback.
 */
export type VelrWorkerVectorEmbedder = (
  inputs: readonly VectorEmbeddingInput[]
) => readonly VectorEmbedding[] | Promise<readonly VectorEmbedding[]>;

type WorkerHandleKind =
  | "stream"
  | "streamTx"
  | "table"
  | "rows"
  | "trace"
  | "tx"
  | "savepoint";

interface WorkerHandleRef {
  readonly id: string;
  readonly kind: WorkerHandleKind;
  readonly name?: string | null;
}

interface WorkerCell {
  readonly type: CellType;
  readonly i64: bigint;
  readonly f64: number;
  readonly data: Uint8Array;
}

interface WorkerError {
  readonly name?: string;
  readonly message: string;
  readonly code?: number;
  readonly stack?: string;
  readonly details?: VelrErrorDetails;
  readonly cause?: WorkerError;
}

interface WorkerResponse {
  readonly id: string;
  readonly result?: unknown;
  readonly error?: WorkerError;
}

interface WorkerEmbedRequest {
  readonly type: "velr.embed";
  readonly requestId: string;
  readonly embedderId: string;
  readonly inputs: readonly VectorEmbeddingInput[];
  readonly dimensions: number;
  readonly control: SharedArrayBuffer;
  readonly output: SharedArrayBuffer;
  readonly error: SharedArrayBuffer;
}

interface PendingCall {
  readonly resolve: (value: unknown) => void;
  readonly reject: (reason: unknown) => void;
}

function workerCellToCell(raw: WorkerCell): Cell {
  return new Cell(raw.type, BigInt(raw.i64), raw.f64, Buffer.from(raw.data));
}

function workerRowsToCells(rows: readonly WorkerCell[][]): Cell[][] {
  return rows.map((row) => row.map(workerCellToCell));
}

function workerBufferToBuffer(value: Uint8Array): Buffer {
  return Buffer.from(value);
}

function arrowIpcPayload(bytes: Buffer | Uint8Array): Uint8Array {
  if (!(bytes instanceof Uint8Array)) {
    throw new VelrTypeError("Arrow IPC bytes must be a Buffer or Uint8Array");
  }
  if (bytes.byteLength === 0) {
    throw new VelrTypeError("Arrow IPC bytes cannot be empty");
  }
  return bytes;
}

function workerQueryParams(params: QueryParams): Readonly<Record<string, unknown>> {
  if (!isQueryMap(params)) throw new VelrTypeError("query params must be a plain object");
  let prepared: Record<string, unknown> | undefined;
  let seen = new WeakSet<object>();
  for (const [name, value] of Object.entries(params)) {
    if (!containsUnsupportedParameterValue(value, seen)) continue;
    if (!Array.isArray(value) || !value.every(isQueryMap)) {
      throw new VelrTypeError(`parameter ${name} must contain only plain objects, arrays, and supported scalar values`);
    }

    // Keep each key present so the worker binder rejects a consumed invalid
    // value. Its normal column projection skips invalid values it never uses.
    prepared ??= { ...params };
    prepared[name] = value.map((row) => Object.fromEntries(Object.entries(row).map(([key, cell]) => [
      key, containsUnsupportedParameterValue(cell, new WeakSet<object>()) ? undefined : cell
    ])));
    // An alias in another parameter still needs validation after a partial scan.
    seen = new WeakSet<object>();
  }
  return prepared ?? params;
}

function deserializeError(error: WorkerError): Error {
  let out: Error;
  if (error.name === "VelrStateError") {
    out = new VelrStateError(error.message, { code: error.code, details: detailsFromWire(error.details), cause: error.cause && deserializeError(error.cause) });
  } else if (error.name === "VelrTypeError") {
    out = new VelrTypeError(error.message, { cause: error.cause && deserializeError(error.cause) });
  } else if (error.name === "VelrQueryError") {
    out = new VelrQueryError(error.message, { code: error.code, details: detailsFromWire(error.details), cause: error.cause && deserializeError(error.cause) });
  } else if (error.name === "VelrError") {
    out = new VelrError(error.message, { code: error.code, details: detailsFromWire(error.details), cause: error.cause && deserializeError(error.cause) });
  } else {
    const cause = error.cause && deserializeError(error.cause);
    out = error.name === "TypeError" ? new TypeError(error.message, { cause })
      : error.name === "RangeError" ? new RangeError(error.message, { cause })
      : new Error(error.message, { cause });
    out.name = error.name ?? "Error";
  }
  if (error.stack) out.stack = error.stack;
  return out;
}

class WorkerRpc {
  readonly worker: Worker;
  onEmbedRequest?: (request: WorkerEmbedRequest) => void;
  #pending = new Map<string, PendingCall>();
  #queryControls = new Map<string, { parent?: string; release: () => void }>();
  #closed = false;
  #nextId = 0;

  constructor(worker: Worker) {
    this.worker = worker;
    worker.on("message", (message: WorkerResponse) => this.#onMessage(message));
    worker.on("error", (err) => this.#rejectAll(err));
    worker.on("exit", (code) => {
      this.#closed = true;
      this.#rejectAll(new Error(`Velr worker exited with code ${code}`));
      for (const entry of this.#queryControls.values()) entry.release();
      this.#queryControls.clear();
    });
  }

  get closed(): boolean {
    return this.#closed;
  }

  call<T>(op: string, payload: Record<string, unknown> = {}): Promise<T> {
    if (this.#closed) return Promise.reject(new VelrStateError("Velr worker is closed"));
    const id = `${Date.now().toString(36)}-${(this.#nextId += 1).toString(36)}`;
    return new Promise<T>((resolve, reject) => {
      this.#pending.set(id, { resolve: resolve as (value: unknown) => void, reject });
      try {
        this.worker.postMessage({ id, op, payload });
      } catch (err) {
        this.#pending.delete(id);
        reject(err);
      }
    });
  }

  async query<T>(
    op: string,
    cypher: string,
    options: (WorkerQueryOptions & CellAsJsOptions) | undefined,
    hasResultHandle = false,
    parent?: string
  ): Promise<T> {
    const invalidOption = invalidQueryOption(options, true);
    if (invalidOption) throw new VelrTypeError(invalidOption);
    const { signal, ...queryOptions } = options ?? {};
    const params = queryOptions.params == null ? queryOptions.params : workerQueryParams(queryOptions.params);
    const payload = {
      cypher,
      options: params === queryOptions.params ? queryOptions : { ...queryOptions, params },
      handle: parent
    };
    if (signal === undefined && queryOptions.timeoutMs === undefined) {
      return this.call<T>(op, payload);
    }
    if (signal !== undefined && !(signal instanceof AbortSignal)) {
      throw new VelrTypeError("signal must be an AbortSignal");
    }
    const control = createQueryControl(queryOptions.timeoutMs);
    const abort = () => control.cancel();
    const release = () => {
      signal?.removeEventListener("abort", abort);
      control.free();
    };
    let retained = false;
    try {
      if (signal?.aborted) abort();
      else signal?.addEventListener("abort", abort, { once: true });
      const result = await this.call<T>(op, { ...payload, queryControl: control.ref() });
      if (hasResultHandle && !this.#closed) {
        const ref = result as WorkerHandleRef;
        this.#queryControls.set(ref.id, { parent, release });
        retained = true;
      }
      return result;
    } finally {
      if (!retained) release();
    }
  }

  releaseQueryControls(handleId: string): void {
    for (const [id, entry] of this.#queryControls) {
      if (id !== handleId && entry.parent !== handleId) continue;
      this.#queryControls.delete(id);
      entry.release();
    }
  }

  async terminate(): Promise<void> {
    this.#closed = true;
    await this.worker.terminate();
  }

  #onMessage(message: WorkerResponse | WorkerEmbedRequest): void {
    if (isEmbedRequest(message)) {
      this.onEmbedRequest?.(message);
      return;
    }
    if (!message || typeof message.id !== "string") return;
    const pending = this.#pending.get(message.id);
    if (!pending) return;
    this.#pending.delete(message.id);
    if (message.error) {
      pending.reject(deserializeError(message.error));
    } else {
      pending.resolve(message.result);
    }
  }

  #rejectAll(err: unknown): void {
    const pending = [...this.#pending.values()];
    this.#pending.clear();
    for (const call of pending) call.reject(err);
  }
}

function isEmbedRequest(message: unknown): message is WorkerEmbedRequest {
  return (
    typeof message === "object" &&
    message !== null &&
    "type" in message &&
    (message as { type?: unknown }).type === "velr.embed"
  );
}

abstract class WorkerHandle {
  #closed = false;

  constructor(
    protected readonly rpc: WorkerRpc,
    protected readonly ref: WorkerHandleRef
  ) {}

  /**
   * Whether this local handle has been marked closed by its own `close()` or
   * finalization call, such as transaction commit or savepoint release. The flag
   * is set before that call's worker request finishes, including when it rejects.
   * Parent closure or consumption through another handle does not update this
   * flag, so `false` does not establish worker-side validity. Requests against
   * invalidated handles may reject with a `VelrStateError`; local closed-handle
   * guards use `VelrStateError`.
   */
  get closed(): boolean {
    return this.#closed;
  }

  protected markClosed(): void {
    this.#closed = true;
  }

  protected call<T>(op: string, payload: Record<string, unknown> = {}): Promise<T> {
    if (this.#closed) {
      return Promise.reject(new VelrStateError(`${this.ref.kind} handle is closed`));
    }
    return this.rpc.call<T>(op, { ...payload, handle: this.ref.id });
  }

  /** Close this handle in the worker. Calling `close()` more than once is safe. */
  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    await this.rpc.call("handle.close", { handle: this.ref.id });
    this.rpc.releaseQueryControls(this.ref.id);
  }

  /** Async dispose hook for JavaScript explicit resource management. */
  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }
}

function tableFromRef(rpc: WorkerRpc, ref: WorkerHandleRef): VelrWorkerTable {
  return new VelrWorkerTable(rpc, ref);
}

function traceFromRef(rpc: WorkerRpc, ref: WorkerHandleRef): VelrWorkerExplainTrace {
  return new VelrWorkerExplainTrace(rpc, ref);
}

/**
 * Asynchronous Velr database connection backed by a Node.js worker thread.
 *
 * Import from the worker subpath:
 *
 * ```ts
 * import { VelrWorker } from "@velr-ai/velr/worker";
 * ```
 *
 * The worker API mirrors the direct `Velr` API, but methods return promises and
 * native execution happens away from the caller's event loop. Individual
 * requests execute in order; an asynchronous transaction callback does not
 * reserve the worker across its awaits. Use one transaction at a time and
 * avoid unrelated calls on this connection until it finishes. Use separate
 * worker connections for independent concurrent transaction scopes. Worker
 * communication failures can reject calls with ordinary Node.js errors.
 */
export class VelrWorker {
  /** Underlying Node.js worker thread. */
  readonly worker: Worker;
  #rpc: WorkerRpc;
  #embedders = new Map<string, VelrWorkerVectorEmbedder>();
  #embedderNames = new Map<string, string>();
  #closed = false;

  private constructor(rpc: WorkerRpc) {
    this.#rpc = rpc;
    this.#rpc.onEmbedRequest = (request) => {
      this.#handleEmbedRequest(request);
    };
    this.worker = rpc.worker;
  }

  /**
   * Open a database for reading and writing in a worker thread.
   *
   * Pass `null` or omit `path` for an in-memory database. File paths open or
   * create a persistent database. Fulltext and vector indexes require a file.
   * Pass `options.extensions` to register trusted native extensions on this worker connection.
   * Opening never migrates automatically. Close the returned worker when all
   * queries and results are finished; open failures reject with `VelrError`.
   * Migrate supported older databases before graph queries or transactions.
   */
  static async open(path: string | null = null, options: VelrWorkerOptions & OpenOptions = {}): Promise<VelrWorker> {
    return VelrWorker.#open("db.open", path, options);
  }

  /**
   * Create a new database in a worker thread.
   *
   * Pass a new file path, or `null` or `":memory:"` for an in-memory database.
   * Use `options.inlineEdgeProperties` to choose the property at creation.
   * Existing paths, invalid options, and unsupported runtimes reject the
   * promise. Close the returned connection or use it with `await using`.
   */
  static async create(
    path: string | null = null,
    options: VelrWorkerOptions & CreateOptions = {}
  ): Promise<VelrWorker> {
    const client = VelrWorker.#spawn(options);
    try {
      await client.#rpc.call("db.create", { path, inlineEdgeProperties: options.inlineEdgeProperties });
      return client;
    } catch (err) {
      await client.#rpc.terminate();
      throw err;
    }
  }

  /**
   * Open an existing supported database for reads without creating,
   * initializing, migrating, or repairing it. Missing files or unsupported
   * schemas reject with `VelrError`. Close the returned worker when finished.
   * Pass `options.extensions` to register trusted native extensions for reads.
   * Migrate supported older databases on a writable connection, then reopen
   * read-only workers before querying.
   */
  static async openReadonly(path: string, options: VelrWorkerOptions & OpenOptions = {}): Promise<VelrWorker> {
    return VelrWorker.#open("db.openReadonly", path, options);
  }

  static async #open(
    operation: "db.open" | "db.openReadonly",
    path: string | null,
    options: VelrWorkerOptions & OpenOptions
  ): Promise<VelrWorker> {
    const { extensions } = options;
    // Send only the descriptor values so extension instances and accessors work across threads.
    const descriptors = Array.isArray(extensions)
      ? Array.from(extensions, (extension) => extension && {
        path: extension.path,
        memoryLimitBytes: extension.memoryLimitBytes
      })
      : extensions;
    const client = VelrWorker.#spawn(options);
    try {
      await client.#rpc.call(operation, { path, extensions: descriptors });
      return client;
    } catch (error) {
      await client.#rpc.terminate();
      throw error;
    }
  }

  static #spawn(options: VelrWorkerOptions): VelrWorker {
    const extraWorkerData =
      options.workerData && typeof options.workerData === "object" ? options.workerData : {};
    const worker = new Worker(new URL("./runtime-worker.js", import.meta.url), {
      execArgv: process.execArgv.filter((arg) => !arg.startsWith("--input-type")),
      workerData: extraWorkerData
    });
    return new VelrWorker(new WorkerRpc(worker));
  }

  /** Whether this worker connection has already been closed. */
  get closed(): boolean {
    return this.#closed || this.#rpc.closed;
  }

  /**
   * Return the inline edge property names in configured order.
   *
   * The selection remains available after reopening the database. Returns an
   * empty array when no property is selected. A closed connection or runtime
   * that cannot report the selection rejects the promise.
   */
  async inlineEdgeProperties(): Promise<string[]> {
    return this.#rpc.call("db.inlineEdgeProperties");
  }

  /** Return the schema version stored in the opened database. */
  async schemaVersion(): Promise<number> {
    return this.#rpc.call("db.schemaVersion");
  }

  /** Return the schema version expected by the loaded Velr runtime. */
  async currentSchemaVersion(): Promise<number> {
    return this.#rpc.call("db.currentSchemaVersion");
  }

  /** Return `true` when the database schema is older than the runtime schema. */
  async needsMigration(): Promise<boolean> {
    return this.#rpc.call("db.needsMigration");
  }

  /**
   * Explicitly migrate a writable database outside an active transaction.
   * Resolves to the before/after versions, status, and applied steps; failures
   * reject with `VelrError`. Opening a worker never migrates automatically.
   * Migrate supported older databases before graph queries or transactions;
   * reopen read-only workers after another connection migrates the file.
   */
  async migrate(): Promise<MigrationReport> {
    return this.#rpc.call("db.migrate");
  }

  /**
   * Compact a writable current-schema file outside an active transaction.
   * Resolves without a value; unmet prerequisites reject with `VelrError`.
   */
  async vacuum(): Promise<void> {
    await this.#rpc.call("db.vacuum");
  }

  /**
   * Register or replace a vector embedder for worker-side vector indexes.
   *
   * Embedder-backed vector indexes reference this name from
   * `CREATE VECTOR INDEX ... OPTIONS { indexConfig: { embedder: 'name' } }`.
   * Register it separately on each worker connection that needs embeddings,
   * including after reopening; registration is not persisted with the file.
   * Registration itself, index creation/recovery, indexed writes or their
   * commit, and text queries through vector procedures can request embeddings.
   * Register before those operations. If an embedder-backed index has pending
   * transaction updates, commit or roll back before searching that index.
   *
   * The callback runs on the calling thread and may be asynchronous. Database
   * work runs in the worker; CPU-intensive embedder code still blocks the
   * calling thread unless the application offloads that computation. Return one
   * finite embedding for each input in the same order and with the requested
   * dimensions. The callback is retained until replacement or close. Do not
   * call the same worker from its callback; doing so cannot complete while
   * that worker waits for the callback. Callback failures fail the requesting
   * query or index operation. Names must be nonempty and contain no NUL;
   * invalid names or callbacks reject with `VelrTypeError`. Runtime support,
   * registration, and index failures reject with `VelrError`; closed or
   * invalidated workers may reject with a `VelrStateError`.
   *
   * Stored-vector indexes, such as `CREATE VECTOR INDEX ... ON (n.embedding)`,
   * index the vector/list property directly and do not use a registered
   * embedder.
   *
   * Common vector `indexConfig` keys are `dimensions` / `` `vector.dimensions` ``,
   * `metric` / `` `vector.similarity_function` ``, `embedder`,
   * `` `vector.hnsw.m` `` (`1..512`), `` `vector.hnsw.ef_construction` ``
   * (`1..3200`), and `` `vector.hnsw.ef_search` `` (`1..3200`).
   */
  async registerVectorEmbedder(name: string, embedder: VelrWorkerVectorEmbedder): Promise<void> {
    if (typeof name !== "string") throw new VelrTypeError("vector embedder name must be a string");
    if (name.length === 0) throw new VelrTypeError("vector embedder name cannot be empty");
    if (typeof embedder !== "function") throw new VelrTypeError("vector embedder must be a function");

    const embedderId = `${name}:${Date.now().toString(36)}:${Math.random()
      .toString(36)
      .slice(2)}`;
    const previous = this.#embedderNames.get(name);
    this.#embedders.set(embedderId, embedder);
    try {
      await this.#rpc.call("db.registerVectorEmbedderBridge", { name, embedderId });
      if (previous) this.#embedders.delete(previous);
      this.#embedderNames.set(name, embedderId);
    } catch (err) {
      this.#embedders.delete(embedderId);
      throw err;
    }
  }

  /**
   * Execute Cypher and return an async stream of result tables.
   * Cancellation and deadlines apply through result fetching.
   * Close the returned stream when finished.
   */
  async exec(cypher: string, options?: WorkerQueryOptions): Promise<VelrWorkerStream> {
    const ref = await this.#rpc.query<WorkerHandleRef>("db.exec", cypher, options, true);
    return new VelrWorkerStream(this.#rpc, ref);
  }

  /**
   * Execute Cypher and return exactly one result table.
   *
   * The promise rejects when the statement produces no tables or multiple
   * tables. Cancellation and deadlines apply through result fetching.
   * Close the returned table when finished.
   */
  async execOne(cypher: string, options?: WorkerQueryOptions): Promise<VelrWorkerTable> {
    const ref = await this.#rpc.query<WorkerHandleRef>("db.execOne", cypher, options, true);
    return tableFromRef(this.#rpc, ref);
  }

  /** Execute Cypher and discard all result tables. Supports cancellation and deadlines. */
  async run(cypher: string, options?: WorkerQueryOptions): Promise<void> {
    await this.#rpc.query("db.run", cypher, options);
  }

  /** Alias for `run()`. */
  async execute(cypher: string, options?: WorkerQueryOptions): Promise<void> {
    await this.run(cypher, options);
  }

  /**
   * Bind an Arrow IPC file/Feather v2 payload as a logical table.
   *
   * IPC streams are not accepted by the current ABI.
   */
  async bindArrowIpc(logical: string, ipcBytes: Buffer | Uint8Array): Promise<void> {
    await this.#rpc.call("db.bindArrowIpc", {
      logical,
      ipcBytes: arrowIpcPayload(ipcBytes)
    });
  }

  /**
   * Run a function inside a worker transaction.
   *
   * The transaction commits when `fn` resolves and rolls back when `fn` rejects,
   * unless the callback has already committed or rolled back. Resolves to the
   * callback result and propagates its rejection or a transaction failure.
   * Consume and close result handles before the callback finishes; copied cells,
   * objects, and explain snapshots can outlive it. Only one transaction may be
   * active on this connection. A writable transaction reserves the writer slot;
   * use a separate read-only connection for a snapshot while another writes.
   *
   * The worker orders individual requests, not the entire callback scope. Do
   * not start another transaction or send unrelated connection calls while
   * this callback is pending. Await its result before reusing the connection,
   * or use separate worker connections for independent work. Callback errors
   * propagate unless rollback cleanup itself fails.
   */
  async transaction<T>(fn: (tx: VelrWorkerTx) => T | Promise<T>): Promise<T> {
    const tx = await this.beginTx();
    let committed = false;
    try {
      const result = await fn(tx);
      if (!tx.closed) await tx.commit();
      committed = true;
      return result;
    } finally {
      if (!committed && !tx.closed) {
        await tx.rollback();
      }
    }
  }

  /**
   * Execute Cypher and convert the single result table into objects.
   *
   * Column names become object keys and cell conversion follows `Cell.asJs()`.
   * Cancellation and deadlines apply to execution and collection.
   */
  async query<T extends Record<string, unknown> = Record<string, unknown>>(
    cypher: string,
    options?: WorkerQueryOptions & CellAsJsOptions
  ): Promise<T[]> {
    return this.#rpc.query<T[]>("db.query", cypher, options);
  }

  /**
   * Return plan diagnostics using `EXPLAIN`. Accepts no parameter bindings or options.
   *
   * Keep this connection and the returned trace open until reading finishes,
   * then close the trace. Closing the parent invalidates it. Copied `snapshot()`
   * and `toCompactString()` results remain usable after handle closure.
   * Query/runtime failures reject with `VelrError`, invalid host arguments with
   * `VelrTypeError`; closed or invalidated worker handles may reject with a
   * `VelrStateError` or `VelrError`.
   */
  async explain(cypher: string): Promise<VelrWorkerExplainTrace> {
    const ref = await this.#rpc.call<WorkerHandleRef>("db.explain", { cypher });
    return traceFromRef(this.#rpc, ref);
  }

  /**
   * Return plan diagnostics using `EXPLAIN ANALYZE`.
   *
   * Accepts no parameter bindings or query options. Planning may evaluate
   * intermediate steps in a rollback scope. Graph changes do not persist. The
   * trace has no actual row counts or execution timings. Keep this connection
   * and the returned trace open while reading, then close the trace.
   * Copied snapshots and compact strings survive handle closure. Query/runtime
   * failures reject with `VelrError`, invalid host arguments with `VelrTypeError`;
   * closed or invalidated worker handles may reject with a `VelrStateError`.
   */
  async explainAnalyze(cypher: string): Promise<VelrWorkerExplainTrace> {
    const ref = await this.#rpc.call<WorkerHandleRef>("db.explainAnalyze", { cypher });
    return traceFromRef(this.#rpc, ref);
  }

  /**
   * Start this connection's single explicit transaction in the worker.
   *
   * A writable transaction reserves the writer slot. For a snapshot while
   * another connection writes, begin a transaction on a separate read-only
   * connection. Use transaction methods until finalization and close its results
   * first. Commit persists writes; rollback or close discards uncommitted work.
   * Keep the parent connection open. Use savepoints for nested scopes.
   * An already-active transaction or begin failure rejects with `VelrError`;
   * closed worker requests may reject with a `VelrStateError`.
   * Do not interleave unrelated calls or another transaction on this connection.
   */
  async beginTx(): Promise<VelrWorkerTx> {
    const ref = await this.#rpc.call<WorkerHandleRef>("db.beginTx");
    return new VelrWorkerTx(this.#rpc, ref);
  }

  /**
   * Close the database connection and terminate the worker thread.
   *
   * Calling `close()` more than once is safe.
   */
  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    try {
      await this.#rpc.call("db.close");
    } finally {
      this.#embedders.clear();
      this.#embedderNames.clear();
      await this.#rpc.terminate();
    }
  }

  /** Async dispose hook for JavaScript explicit resource management. */
  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }

  #handleEmbedRequest(request: WorkerEmbedRequest): void {
    void (async () => {
      const control = new Int32Array(request.control);
      const output = new Float32Array(request.output);
      const error = new Uint8Array(request.error);
      try {
        const embedder = this.#embedders.get(request.embedderId);
        if (!embedder) throw new VelrError("worker vector embedder is not registered");

        const vectors = await embedder(request.inputs);
        if (vectors.length !== request.inputs.length) {
          throw new VelrError(
            `vector embedder returned ${vectors.length} embeddings for ${request.inputs.length} inputs`
          );
        }

        let offset = 0;
        vectors.forEach((vector, rowIdx) => {
          if (vector.length !== request.dimensions) {
            throw new VelrError(
              `vector embedder returned ${vector.length} dimensions for input ${rowIdx}; expected ${request.dimensions}`
            );
          }
          for (let dimIdx = 0; dimIdx < vector.length; dimIdx += 1) {
            const value = Number(vector[dimIdx]);
            if (!Number.isFinite(value)) {
              throw new VelrError(
                `vector embedder returned a non-finite value for input ${rowIdx} at dimension ${dimIdx}`
              );
            }
            output[offset] = value;
            offset += 1;
          }
        });
        Atomics.store(control, 0, 1);
      } catch (err) {
        writeSharedError(error, vectorEmbedderErrorMessage(err));
        Atomics.store(control, 0, -1);
      } finally {
        Atomics.notify(control, 0, 1);
      }
    })();
  }
}

function writeSharedError(buffer: Uint8Array, message: string): void {
  if (buffer.length === 0) return;
  buffer.fill(0);
  const bytes = Buffer.from(message, "utf8").subarray(0, Math.max(0, buffer.length - 1));
  buffer.set(bytes, 0);
}

/**
 * Async stream of result tables returned by `VelrWorker.exec()`.
 *
 * Close the stream when finished to release worker-side native resources.
 */
export class VelrWorkerStream extends WorkerHandle implements AsyncIterable<VelrWorkerTable> {
  /** Return the next result table, or `null` when the stream is exhausted. */
  async nextTable(): Promise<VelrWorkerTable | null> {
    const ref = await this.call<WorkerHandleRef | null>("stream.nextTable");
    return ref ? tableFromRef(this.rpc, ref) : null;
  }

  /** Iterate over result tables until the stream is exhausted. */
  async *[Symbol.asyncIterator](): AsyncIterator<VelrWorkerTable> {
    for (;;) {
      const table = await this.nextTable();
      if (!table) return;
      yield table;
    }
  }
}

/**
 * Async stream of result tables returned by `VelrWorkerTx.exec()`.
 *
 * Close the stream when finished to release transaction-scoped resources.
 */
export class VelrWorkerStreamTx extends WorkerHandle implements AsyncIterable<VelrWorkerTable> {
  /** Return the next transaction result table, or `null` when exhausted. */
  async nextTable(): Promise<VelrWorkerTable | null> {
    const ref = await this.call<WorkerHandleRef | null>("streamTx.nextTable");
    return ref ? tableFromRef(this.rpc, ref) : null;
  }

  /** Iterate over result tables until the stream is exhausted. */
  async *[Symbol.asyncIterator](): AsyncIterator<VelrWorkerTable> {
    for (;;) {
      const table = await this.nextTable();
      if (!table) return;
      yield table;
    }
  }
}

/**
 * Result table handle returned by worker query APIs. Close it when finished;
 * keep its parent connection or transaction open, plus the producing stream
 * for tables returned by `exec()`. Closing a parent invalidates its children.
 *
 * The methods mirror `Table`, but every operation crosses the worker boundary
 * and therefore returns a promise.
 */
export class VelrWorkerTable extends WorkerHandle {
  /** Return the number of columns in this table. */
  async columnCount(): Promise<number> {
    return this.call("table.columnCount");
  }

  /** Return column names in result order. */
  async columnNames(): Promise<readonly string[]> {
    return this.call("table.columnNames");
  }

  /** Open an async streaming row cursor for this table. */
  async rows(): Promise<VelrWorkerRows> {
    const ref = await this.call<WorkerHandleRef>("table.rows");
    return new VelrWorkerRows(this.rpc, ref);
  }

  /**
   * Visit rows in order with `fn(row, zeroBasedIndex)` on the caller's thread.
   *
   * Each returned promise is awaited before fetching the next row. A callback
   * throw or rejection stops iteration and rejects this call; fetch failures
   * also reject. The temporary cursor closes on success or failure, while the
   * caller still owns the table. A cleanup failure can replace an earlier error.
   * Returned cells own their data and survive closing result handles.
   */
  async forEachRow(fn: (row: readonly Cell[], index: number) => void | Promise<void>): Promise<void> {
    const rows = await this.rows();
    try {
      let index = 0;
      for await (const row of rows) {
        await fn(row, index);
        index += 1;
      }
    } finally {
      await rows.close();
    }
  }

  /**
   * Collect all rows into an array.
   *
   * Fetches the whole result before mapping; use `forEachRow()` for incremental
   * processing. Without a mapper, each row is returned as a fresh `Cell[]`.
   * A mapper receives cells and a zero-based index on the caller's thread;
   * each returned promise is awaited in row order. Mapping exceptions or
   * rejections stop mapping and reject this call; query/fetch failures also
   * reject. All rows/output are materialized in memory. The caller still owns
   * the table; copied cells and values survive closing it or its parents.
   */
  async collect<T = Cell[]>(map?: (row: readonly Cell[], index: number) => T | Promise<T>): Promise<T[]> {
    const rawRows = await this.call<WorkerCell[][]>("table.collect");
    const rows = workerRowsToCells(rawRows);
    const out: T[] = [];
    for (let i = 0; i < rows.length; i += 1) {
      out.push(map ? await map(rows[i]!, i) : ([...rows[i]!] as T));
    }
    return out;
  }

  /**
   * Convert all rows into objects keyed by column name.
   *
   * Cell values are converted using `Cell.asJs(options)` in the worker.
   * Use unique result aliases; Cypher rejects duplicate result column names.
   * The generic `T` does not validate runtime result shapes. All rows are
   * collected in memory; query and fetch failures reject the promise.
   */
  async toObjects<T extends Record<string, unknown> = Record<string, unknown>>(
    options: CellAsJsOptions = {}
  ): Promise<T[]> {
    return this.call<T[]>("table.toObjects", { options });
  }

  /**
   * Export an owned Arrow IPC file/Feather v2 `Buffer`; no Arrow peer is needed.
   *
   * The buffer outlives this table and its parents. Export can materialize all
   * rows and use memory proportional to the result. Types are inferred per
   * result: numeric columns may be integer/floating-point; incompatible mixed
   * kinds become strings. Lists, maps, nodes, relationships, and paths become
   * JSON strings in UTF-8 columns, rather than nested Arrow arrays. Nulls remain null, and
   * empty/all-null columns use UTF-8 strings. Inspect the exported schema.
   * Runtime support, row-read, conversion, or export failures reject with
   * `VelrError`. Closed or invalidated worker handles may reject with a
   * `VelrStateError` or `VelrError`.
   */
  async toArrowIpc(): Promise<Buffer> {
    return workerBufferToBuffer(await this.call<Uint8Array>("table.toArrowIpc"));
  }

  /**
   * Convert this table to an Apache Arrow table.
   *
   * Requires the optional `apache-arrow` peer dependency in the caller process.
   * Uses the inferred schema and JSON-string conversion of `toArrowIpc()`.
   * Keep the table and its parents open until the promise resolves; the
   * returned Arrow table then owns its data independently. Missing dependencies
   * and result export/conversion failures reject the promise.
   */
  async toArrowTable(): Promise<unknown> {
    const arrow = await import("apache-arrow");
    const tableFromIPC = (arrow as any).tableFromIPC;
    if (typeof tableFromIPC !== "function") {
      throw new VelrError("installed apache-arrow package does not expose tableFromIPC()");
    }
    return tableFromIPC(await this.toArrowIpc());
  }
}

/** Async row cursor for a `VelrWorkerTable`. */
export class VelrWorkerRows extends WorkerHandle implements AsyncIterable<Cell[]> {
  /** Return the next row, or `null` when the cursor is exhausted. */
  async next(): Promise<Cell[] | null> {
    const row = await this.call<WorkerCell[] | null>("rows.next");
    return row ? row.map(workerCellToCell) : null;
  }

  /** Iterate over rows until the cursor is exhausted. */
  async *[Symbol.asyncIterator](): AsyncIterator<Cell[]> {
    for (;;) {
      const row = await this.next();
      if (!row) return;
      yield row;
    }
  }
}

/**
 * Worker-backed explain or explain-analyze trace.
 *
 * Keep this trace and its parent connection or transaction open while reading
 * it, and close the trace when finished. Parent closure invalidates the live
 * trace even when its local `closed` property remains false. Invalidated-worker
 * requests may reject with a `VelrStateError`; local guards use `VelrStateError`,
 * and runtime/read failures use `VelrError`.
 *
 * Indexed methods read individual entries; `snapshot()` copies the full trace
 * into plain JavaScript objects. Copied snapshots, metadata, and compact strings
 * survive handle closure. Explain output is diagnostic and may change between
 * releases.
 */
export class VelrWorkerExplainTrace extends WorkerHandle {
  /** Return the number of plans in this trace. */
  async planCount(): Promise<number> {
    return this.call("trace.planCount");
  }

  /** Return metadata for a plan by zero-based plan index. */
  async planMeta(planIdx: number): Promise<ExplainPlanMeta> {
    return this.call("trace.planMeta", { planIdx });
  }

  /** Return the number of steps in a plan. */
  async stepCount(planIdx: number): Promise<number> {
    return this.call("trace.stepCount", { planIdx });
  }

  /** Return metadata for a step by zero-based plan and step indexes. */
  async stepMeta(planIdx: number, stepIdx: number): Promise<ExplainStepMeta> {
    return this.call("trace.stepMeta", { planIdx, stepIdx });
  }

  /** Return the number of SQL statements attached to a step. */
  async statementCount(planIdx: number, stepIdx: number): Promise<number> {
    return this.call("trace.statementCount", { planIdx, stepIdx });
  }

  /** Return metadata for a SQL statement by zero-based indexes. */
  async statementMeta(
    planIdx: number,
    stepIdx: number,
    stmtIdx: number
  ): Promise<ExplainStatementMeta> {
    return this.call("trace.statementMeta", { planIdx, stepIdx, stmtIdx });
  }

  /** Return one SQLite plan-detail row for a SQL statement. */
  async sqlitePlanDetail(
    planIdx: number,
    stepIdx: number,
    stmtIdx: number,
    detailIdx: number
  ): Promise<string> {
    return this.call("trace.sqlitePlanDetail", { planIdx, stepIdx, stmtIdx, detailIdx });
  }

  /** Copy the full trace into plain JavaScript objects. */
  async snapshot(): Promise<ExplainPlan[]> {
    return this.call("trace.snapshot");
  }

  /** Render the trace using Velr's compact human-readable format. */
  async toCompactString(): Promise<string> {
    return this.call("trace.toCompactString");
  }
}

/**
 * Explicit transaction running inside a Velr worker.
 *
 * Create transactions with `VelrWorker.beginTx()` or `VelrWorker.transaction()`.
 * Only one may be active on the connection. Finish its result handles before
 * commit, rollback, or close; finalization invalidates its worker-side children
 * without updating every child's local `closed` property. Avoid unrelated
 * connection calls and overlapping transaction/savepoint scopes during awaits.
 * Use separate worker connections for independent concurrent work.
 */
export class VelrWorkerTx extends WorkerHandle {
  /**
   * Execute Cypher inside this transaction and return an async stream of result tables.
   * Cancellation and deadlines apply through result fetching. Close the stream when finished.
   */
  async exec(cypher: string, options?: WorkerQueryOptions): Promise<VelrWorkerStreamTx> {
    const ref = await this.rpc.query<WorkerHandleRef>("tx.exec", cypher, options, true, this.ref.id);
    return new VelrWorkerStreamTx(this.rpc, ref);
  }

  /**
   * Execute Cypher inside this transaction and return exactly one result table.
   *
   * The promise rejects when the statement produces no tables or multiple
   * tables. Cancellation and deadlines apply through result fetching.
   * Close the returned table when finished.
   */
  async execOne(cypher: string, options?: WorkerQueryOptions): Promise<VelrWorkerTable> {
    const ref = await this.rpc.query<WorkerHandleRef>("tx.execOne", cypher, options, true, this.ref.id);
    return tableFromRef(this.rpc, ref);
  }

  /** Execute Cypher inside this transaction, supporting cancellation and deadlines. */
  async run(cypher: string, options?: WorkerQueryOptions): Promise<void> {
    await this.rpc.query("tx.run", cypher, options, false, this.ref.id);
  }

  /** Alias for `run()`. */
  async execute(cypher: string, options?: WorkerQueryOptions): Promise<void> {
    await this.run(cypher, options);
  }

  /**
   * Bind an Arrow IPC file/Feather v2 payload for use inside this transaction.
   *
   * The binding follows transaction visibility and disappears when the
   * transaction ends.
   */
  async bindArrowIpc(logical: string, ipcBytes: Buffer | Uint8Array): Promise<void> {
    await this.call("tx.bindArrowIpc", {
      logical,
      ipcBytes: arrowIpcPayload(ipcBytes)
    });
  }

  /**
   * Execute Cypher inside this transaction and convert one result table into objects.
   * Cancellation and deadlines apply to execution and collection.
   */
  async query<T extends Record<string, unknown> = Record<string, unknown>>(
    cypher: string,
    options?: WorkerQueryOptions & CellAsJsOptions
  ): Promise<T[]> {
    return this.rpc.query<T[]>("tx.query", cypher, options, false, this.ref.id);
  }

  /**
   * Return plan diagnostics using `EXPLAIN` inside this transaction.
   *
   * Accepts no parameter bindings or query options. Keep the trace, transaction,
   * and connection open while reading; close the trace before finalization.
   * Copied snapshots and compact strings remain usable afterward. Query/runtime
   * failures reject with `VelrError`, invalid host arguments with `VelrTypeError`;
   * closed or invalidated handles may reject with a `VelrStateError`.
   */
  async explain(cypher: string): Promise<VelrWorkerExplainTrace> {
    const ref = await this.call<WorkerHandleRef>("tx.explain", { cypher });
    return traceFromRef(this.rpc, ref);
  }

  /**
   * Return plan diagnostics using `EXPLAIN ANALYZE` inside this transaction.
   *
   * Planning may evaluate intermediate steps in a rollback scope. Graph
   * changes do not persist. The trace has no actual row counts or execution timings.
   * Accepts no parameter bindings or query options. Keep the trace, transaction,
   * and connection open while reading; close the trace before finalization.
   * Copied snapshots and compact strings survive closure. Query/runtime failures
   * reject with `VelrError`, invalid host arguments with `VelrTypeError`; closed
   * or invalidated handles may reject with a `VelrStateError`.
   */
  async explainAnalyze(cypher: string): Promise<VelrWorkerExplainTrace> {
    const ref = await this.call<WorkerHandleRef>("tx.explainAnalyze", { cypher });
    return traceFromRef(this.rpc, ref);
  }

  /** Create an anonymous savepoint. */
  async savepoint(): Promise<VelrWorkerSavepoint> {
    const ref = await this.call<WorkerHandleRef>("tx.savepoint");
    return new VelrWorkerSavepoint(this.rpc, ref);
  }

  /**
   * Run a function inside an anonymous savepoint.
   *
   * The savepoint is released when `fn` resolves and rolled back when `fn`
   * rejects, unless the callback already consumed it.
   */
  async withSavepoint<T>(
    fn: (savepoint: VelrWorkerSavepoint) => T | Promise<T>
  ): Promise<T> {
    const savepoint = await this.savepoint();
    let completed = false;
    try {
      const result = await fn(savepoint);
      if (!savepoint.closed) await savepoint.release();
      completed = true;
      return result;
    } finally {
      if (!completed && !savepoint.closed) await savepoint.rollback();
    }
  }

  /**
   * Create a named savepoint.
   *
   * Named savepoints are stack-like: only the newest named savepoint can be
   * released directly. `rollbackTo(name)` retains the named target and removes
   * newer named savepoints.
   */
  async savepointNamed(name: string): Promise<VelrWorkerSavepoint> {
    const ref = await this.call<WorkerHandleRef>("tx.savepointNamed", { name });
    return new VelrWorkerSavepoint(this.rpc, ref);
  }

  /**
   * Run a function inside a named savepoint.
   *
   * The savepoint is released on success and rolled back on failure, unless the
   * callback already consumed it.
   */
  async withSavepointNamed<T>(
    name: string,
    fn: (savepoint: VelrWorkerSavepoint) => T | Promise<T>
  ): Promise<T> {
    const savepoint = await this.savepointNamed(name);
    let completed = false;
    try {
      const result = await fn(savepoint);
      if (!savepoint.closed) await savepoint.release();
      completed = true;
      return result;
    } finally {
      if (!completed && !savepoint.closed) await savepoint.rollback();
    }
  }

  /**
   * Roll back to a named savepoint and keep that savepoint active.
   *
   * Newer named savepoints are invalidated.
   */
  async rollbackTo(name: string): Promise<void> {
    await this.call("tx.rollbackTo", { name });
  }

  /** Release the newest active named savepoint with `name`. */
  async releaseSavepoint(name: string): Promise<void> {
    await this.call("tx.releaseSavepoint", { name });
  }

  /**
   * Commit writes and close the transaction and its worker-side children.
   *
   * Marks this local handle closed before the request finishes, including if
   * commit rejects. Repeated calls on this marked handle do nothing. Child
   * local `closed` properties may remain false after invalidation.
   */
  async commit(): Promise<void> {
    if (this.closed) return;
    this.markClosed();
    await this.rpc.call("tx.commit", { handle: this.ref.id });
    this.rpc.releaseQueryControls(this.ref.id);
  }

  /**
   * Discard uncommitted writes and close the transaction and its worker-side children.
   *
   * Marks this local handle closed before the request finishes, including if
   * rollback rejects. Repeated calls on this marked handle do nothing. Child
   * local `closed` properties may remain false after invalidation.
   */
  async rollback(): Promise<void> {
    if (this.closed) return;
    this.markClosed();
    await this.rpc.call("tx.rollback", { handle: this.ref.id });
    this.rpc.releaseQueryControls(this.ref.id);
  }
}

/**
 * Worker-backed transaction savepoint handle.
 *
 * Release to keep changes after the savepoint, or roll back to undo them.
 */
export class VelrWorkerSavepoint extends WorkerHandle {
  /** Savepoint name, or `null` for anonymous savepoints. */
  readonly name: string | null;

  /** @internal Savepoints are created by transaction methods. */
  constructor(rpc: WorkerRpc, ref: WorkerHandleRef) {
    super(rpc, ref);
    this.name = ref.name ?? null;
  }

  /**
   * Release this savepoint, keeping its changes pending in the transaction.
   *
   * Marks this local handle closed before the worker request finishes, including
   * if release rejects. Repeated calls on this marked handle do nothing. Keep
   * the parent transaction open; releasing an invalidated savepoint can reject
   * with an `VelrStateError` or `VelrError`.
   */
  async release(): Promise<void> {
    if (this.closed) return;
    this.markClosed();
    await this.rpc.call("savepoint.release", { handle: this.ref.id });
  }

  /**
   * Roll back changes made after this savepoint and release it.
   *
   * Marks this local handle closed before the worker request finishes, including
   * if rollback rejects. Repeated calls on this marked handle do nothing. Keep
   * the parent transaction open; an invalidated savepoint can reject with an
   * `VelrStateError` or `VelrError`.
   */
  async rollback(): Promise<void> {
    if (this.closed) return;
    this.markClosed();
    await this.rpc.call("savepoint.rollback", { handle: this.ref.id });
  }
}
