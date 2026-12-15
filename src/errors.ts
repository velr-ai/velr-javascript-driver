import { VelrErrorCategory, type VelrErrorDetail } from "./error-identifiers.js";

/** A one-based source position, with columns measured in display cells. */
export interface VelrErrorPosition {
  /** One-based line in the original submitted query. */
  readonly line: number;
  /** One-based display column. */
  readonly column: number;
}

/** Machine-readable failure details; diagnostic prose may change between releases. */
export interface VelrErrorDetails {
  /** Diagnostic contract version. */
  readonly version: 1;
  /** Broad runtime kind, such as query, state, or io. */
  readonly kind: string | null;
  /** Portable OS failure kind, when available. */
  readonly ioKind: string | null;
  /** Native OS error number, when available. */
  readonly osCode: number | null;
  /** Operation associated with an OS failure, when available. */
  readonly operation: string | null;
  /** Database path associated with an OS failure, when available. */
  readonly path: string | null;
  /** Stable failure category, when known. */
  readonly category: VelrErrorCategory | null;
  /** Stable detail identifier, when known. */
  readonly detail: VelrErrorDetail | null;
  /** Language-defined failure phase, when applicable. */
  readonly phase: "compile" | "runtime" | null;
  /** Short explanation for presentation, not programmatic classification. */
  readonly message: string;
  /** Suggested remediation, when available. */
  readonly hint: string | null;
  /** Position in the query, when it can be identified. */
  readonly position: VelrErrorPosition | null;
  /** Whether the condition may clear; this does not promise safe replay of writes. */
  readonly retryable: boolean;
  /** SQLite extended result code, when this failure originated in SQLite. */
  readonly sqliteErrorCode: number | null;
  /** SQLite result-code name, when available. */
  readonly sqliteErrorName: string | null;
}

/** Options for preserving native status, structured details, and an underlying cause. */
export interface VelrErrorOptions {
  /** Numeric native status; omitted for failures originating in JavaScript. */
  readonly code?: number;
  /** Structured diagnostic data, independent of the rendered error message. */
  readonly details?: VelrErrorDetails;
  /** Original failure when this exception wraps another error. */
  readonly cause?: unknown;
}

/**
 * Base error for query, database, and driver failures.
 *
 * `message` retains the complete rendered diagnostic. Use `category` and `detail`
 * for application decisions, and `explanation` for a short explanation.
 * `report` aliases the original `message`. Classified Cypher failures use the
 * `VelrQueryError` subclass, including errors returned during result fetching.
 * Details may be absent with older runtimes. Query execution and result iteration
 * can both fail. `retryable` identifies a potentially transient condition; callers
 * must decide whether to retry a statement, commit, or complete transaction.
 */
export class VelrError extends Error {
  /** Numeric native status, separate from the diagnostic category. */
  readonly code?: number;
  /** Immutable structured diagnostic details, when supplied by the runtime. */
  readonly details?: VelrErrorDetails;

  /** Create an error retaining the rendered message, native status, and cause. */
  constructor(message: string, options: VelrErrorOptions = {}) {
    super(message, options);
    this.name = "VelrError";
    this.code = options.code;
    const stopCategory = options.code === -5 ? "QueryCancelled" : options.code === -6 ? "DeadlineExceeded" : null;
    this.details = detailsFromWire(options.details) ?? (stopCategory ? Object.freeze({
      version: 1, kind: "state", category: stopCategory, detail: stopCategory, phase: "runtime", message,
      hint: null, position: null, retryable: false, sqliteErrorCode: null, sqliteErrorName: null,
      ioKind: null, osCode: null, operation: null, path: null
    }) : undefined);
  }

  /** Stable category, or null when the runtime did not provide one. */
  get category(): VelrErrorCategory | null { return this.details?.category ?? null; }
  /** Stable detail identifier, or null when unavailable. */
  get detail(): VelrErrorDetail | null { return this.details?.detail ?? null; }
  /** Concise runtime explanation, or the complete message when details are unavailable. */
  get explanation(): string { return this.details?.message ?? this.message; }
  /** Complete rendered diagnostic; aliases the existing standard Error.message. */
  get report(): string { return this.message; }
  /** Language-defined compile/runtime phase, or null for non-query failures. */
  get phase(): "compile" | "runtime" | null { return this.details?.phase ?? null; }
  /** Suggested remediation, or null when unavailable. */
  get hint(): string | null { return this.details?.hint ?? null; }
  /** One-based source position, or null when it cannot be identified. */
  get position(): VelrErrorPosition | null { return this.details?.position ?? null; }
  /** Whether the failure may clear; never an instruction to replay writes blindly. */
  get retryable(): boolean { return this.stopReason === undefined && (this.details?.retryable ?? false); }

  /** Cancellation/deadline outcome, independent of diagnostic text. */
  get stopReason(): "cancelled" | "deadline_exceeded" | undefined {
    if (this.code === -5) return "cancelled";
    if (this.code === -6) return "deadline_exceeded";
    return undefined;
  }
}

/**
 * Base error for classified Cypher compilation and execution failures.
 *
 * Includes syntax, semantic, type, parameter, procedure, entity, constraint,
 * arithmetic, and otherwise classified query failures. Catch it around both
 * execution and result consumption. Cancellation, deadlines, database conditions,
 * I/O, and handle-state failures remain separate VelrError failures.
 *
 * Runtimes without structured diagnostics can leave query failures as VelrError.
 * Category and detail identifiers are never inferred from diagnostic prose.
 */
export class VelrQueryError extends VelrError {
  /** Create a query error retaining its rendered report, optional details, status, and cause. */
  constructor(message: string, options: VelrErrorOptions = {}) {
    super(message, options);
    this.name = "VelrQueryError";
  }
}

/** Error raised for closed, consumed, or otherwise unavailable driver handles. */
export class VelrStateError extends VelrError {
  /** Create a state error with optional native details, local detail identifier, and underlying cause. */
  constructor(message: string, options: VelrErrorOptions & { detail?: string } = {}) {
    super(message, { ...options, details: options.details ?? Object.freeze({
      version: 1, kind: "state", ioKind: null, osCode: null, operation: null, path: null, category: "HandleState", detail: options.detail ?? null, phase: null, message,
      hint: null, position: null, retryable: false, sqliteErrorCode: null, sqliteErrorName: null
    }) });
    this.name = "VelrStateError";
  }
}

/** Error thrown for invalid JavaScript arguments before calling the runtime. */
export class VelrTypeError extends TypeError {
  /** Create a Velr argument/type error, optionally preserving its underlying cause. */
  constructor(message: string, options: { cause?: unknown } = {}) {
    super(message, options);
    this.name = "VelrTypeError";
  }
}

/** @internal Decode the additive diagnostic contract without inspecting rendered prose. */
export function decodeErrorDetails(value: unknown): VelrErrorDetails | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const raw = value as Record<string, unknown>;
  if (raw.version !== 1 || typeof raw.message !== "string") return undefined;
  const optionalText = (value: unknown): string | null => typeof value === "string" ? value : null;
  const rawPosition = raw.position as Record<string, unknown> | null;
  const position = rawPosition && Number.isSafeInteger(rawPosition.line) && Number.isSafeInteger(rawPosition.column)
    && (rawPosition.line as number) > 0 && (rawPosition.column as number) > 0
    ? Object.freeze({ line: rawPosition.line as number, column: rawPosition.column as number }) : null;
  return Object.freeze({
    version: 1, kind: optionalText(raw.kind), ioKind: optionalText(raw.io_kind),
    osCode: Number.isSafeInteger(raw.os_code) ? raw.os_code as number : null,
    operation: optionalText(raw.operation), path: optionalText(raw.path), category: optionalText(raw.category), detail: optionalText(raw.detail),
    phase: raw.phase === "compile" || raw.phase === "runtime" ? raw.phase : null,
    message: raw.message, hint: optionalText(raw.hint), position, retryable: raw.retryable === true,
    sqliteErrorCode: Number.isSafeInteger(raw.sqlite_errorcode) ? raw.sqlite_errorcode as number : null,
    sqliteErrorName: optionalText(raw.sqlite_errorname)
  });
}

/** @internal Restore an immutable diagnostic received from another JavaScript worker. */
export function detailsFromWire(details: VelrErrorDetails | undefined): VelrErrorDetails | undefined {
  return details && decodeErrorDetails({ ...details, sqlite_errorcode: details.sqliteErrorCode, sqlite_errorname: details.sqliteErrorName, io_kind: details.ioKind, os_code: details.osCode });
}

/** @internal Identify the Cypher family from validated diagnostic fields. */
function isQueryDetails(details: VelrErrorDetails | undefined): boolean {
  if (!details) return false;
  switch (details.category) {
    case VelrErrorCategory.SyntaxError:
    case VelrErrorCategory.SemanticError:
    case VelrErrorCategory.TypeError:
    case VelrErrorCategory.ParameterMissing:
    case VelrErrorCategory.ProcedureNotFound:
    case VelrErrorCategory.ProcedureError:
    case VelrErrorCategory.EntityNotFound:
    case VelrErrorCategory.ConstraintVerificationFailed:
    case VelrErrorCategory.ArithmeticError:
      return true;
    case VelrErrorCategory.ArgumentError:
      return details.kind === null || details.kind === "query";
    case VelrErrorCategory.DatabaseBusy:
    case "DatabaseBusyError":
    case VelrErrorCategory.ReadOnlyError:
    case "ReadOnly":
    case VelrErrorCategory.DatabaseStateError:
    case "MigrationRequired":
    case "MigrationRequiredError":
    case VelrErrorCategory.HandleState:
    case "HandleStateError":
    case VelrErrorCategory.IOError:
    case VelrErrorCategory.ResultError:
    case VelrErrorCategory.InternalError:
    case "QueryCancelled":
    case "DeadlineExceeded":
      return false;
    default:
      return details.kind === "query";
  }
}

/** @internal Construct a native subtype from validated metadata, preserving stop-status priority. */
export function nativeError(message: string, options: VelrErrorOptions): VelrError {
  const details = detailsFromWire(options.details);
  const normalized = { ...options, details };
  if (options.code === -5 || options.code === -6) return new VelrError(message, normalized);
  if (details?.category === VelrErrorCategory.HandleState) return new VelrStateError(message, normalized);
  return isQueryDetails(details)
    ? new VelrQueryError(message, normalized)
    : new VelrError(message, normalized);
}

export function vectorEmbedderErrorMessage(error: unknown): string {
  try {
    return String(error instanceof Error ? error.message : error);
  } catch {
    return "vector embedder callback failed";
  }
}
