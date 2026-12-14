/**
 * Known stable error categories returned by Velr or its JavaScript driver.
 *
 * Use these values with structured diagnostic fields. They do not classify
 * rendered messages, and newer runtimes can return additional identifiers.
 */
export const VelrErrorCategory = Object.freeze({
  /** The query contains invalid syntax or fails static query validation. */
  SyntaxError: "SyntaxError",
  /** The query violates a Cypher semantic rule. */
  SemanticError: "SemanticError",
  /** A Cypher value has an incompatible type. */
  TypeError: "TypeError",
  /** An argument is invalid for the requested operation. */
  ArgumentError: "ArgumentError",
  /** The query requires a parameter that the caller did not supply. */
  ParameterMissing: "ParameterMissing",
  /** The query names a procedure unavailable on this connection. */
  ProcedureNotFound: "ProcedureNotFound",
  /** Procedure resolution failed under the active query compatibility profile. */
  ProcedureError: "ProcedureError",
  /** The query references a graph entity that no longer exists. */
  EntityNotFound: "EntityNotFound",
  /** A write violates a graph constraint. */
  ConstraintVerificationFailed: "ConstraintVerificationFailed",
  /** An arithmetic operation is undefined or exceeds its supported range. */
  ArithmeticError: "ArithmeticError",
  /** Database access conflicts with another connection or an active lock. */
  DatabaseBusy: "DatabaseBusy",
  /** The operation requires an initialized or writable database connection. */
  ReadOnlyError: "ReadOnlyError",
  /** The database format or lifecycle state does not satisfy the operation requirements. */
  DatabaseStateError: "DatabaseStateError",
  /** A driver handle is closed, consumed, or otherwise unavailable for the operation. */
  HandleState: "HandleState",
  /** A filesystem or operating-system operation failed. */
  IOError: "IOError",
  /** The operation produced an unsupported number or shape of result tables. */
  ResultError: "ResultError",
  /** The runtime could not complete an operation because of an internal failure. */
  InternalError: "InternalError",
  /** Query execution or result consumption stopped after cancellation. */
  QueryCancelled: "QueryCancelled",
  /** Query execution or result consumption exceeded its deadline. */
  DeadlineExceeded: "DeadlineExceeded",
} as const);

/**
 * A known error category or an identifier supplied by a newer runtime.
 *
 * Known values retain editor completion without rejecting unknown strings.
 */
export type VelrErrorCategory =
  (typeof VelrErrorCategory)[keyof typeof VelrErrorCategory] | (string & {});

/**
 * Known stable detail identifiers returned by Velr or its JavaScript driver.
 *
 * Details identify a specific reason and can occur under more than one
 * category. Check the category alongside the detail when handling a failure.
 * The original diagnostic retains identifiers introduced by newer runtimes.
 */
export const VelrErrorDetail = Object.freeze({
  /** The query contains syntax that cannot be parsed or accepted. */
  UnexpectedSyntax: "UnexpectedSyntax",
  /** A query variable is not defined in the current scope. */
  UndefinedVariable: "UndefinedVariable",
  /** A query calls an unknown function. */
  UnknownFunction: "UnknownFunction",
  /** A variable is bound again where a fresh binding is required. */
  VariableAlreadyBound: "VariableAlreadyBound",
  /** A variable is used with an incompatible graph-entity or value type. */
  VariableTypeConflict: "VariableTypeConflict",
  /** A function call supplies an unsupported number of arguments. */
  InvalidArgumentCount: "InvalidArgumentCount",
  /** A procedure call supplies an unsupported number of arguments. */
  InvalidNumberOfArguments: "InvalidNumberOfArguments",
  /** An argument has an incompatible type. */
  InvalidArgumentType: "InvalidArgumentType",
  /** An argument has a value outside the operation's supported domain. */
  InvalidArgumentValue: "InvalidArgumentValue",
  /** A numeric argument is outside its permitted range. */
  NumberOutOfRange: "NumberOutOfRange",
  /** An expression uses aggregation in an unsupported way. */
  InvalidAggregation: "InvalidAggregation",
  /** An expression mixes aggregation with a reference that is not a grouping key. */
  AmbiguousAggregationExpression: "AmbiguousAggregationExpression",
  /** An aggregate expression contains another aggregate where nesting is forbidden. */
  NestedAggregation: "NestedAggregation",
  /** The branches of a union expose different result columns. */
  DifferentColumnsInUnion: "DifferentColumnsInUnion",
  /** A result contains conflicting column names. */
  ColumnNameConflict: "ColumnNameConflict",
  /** A property assignment contains a value that cannot be stored as a property. */
  InvalidPropertyType: "InvalidPropertyType",
  /** A query parameter is used in a position that does not accept it. */
  InvalidParameterUse: "InvalidParameterUse",
  /** The caller did not supply a required query parameter. */
  MissingParameter: "MissingParameter",
  /** A procedure name is unavailable on this connection. */
  UnknownProcedure: "UnknownProcedure",
  /** Procedure resolution reports an unavailable procedure under the active profile. */
  ProcedureNotFound: "ProcedureNotFound",
  /** A query accesses an entity deleted in the current transaction. */
  DeletedEntityAccess: "DeletedEntityAccess",
  /** A node cannot be deleted while it still has relationships. */
  DeleteConnectedNode: "DeleteConnectedNode",
  /** A merge pattern contains a null property value that cannot identify an entity. */
  MergeReadOwnWrites: "MergeReadOwnWrites",
  /** An arithmetic operation divides by zero. */
  DivisionByZero: "DivisionByZero",
  /** Integer arithmetic or a literal exceeds the supported integer range. */
  IntegerOverflow: "IntegerOverflow",
  /** A floating-point literal exceeds the finite floating-point range. */
  FloatingPointOverflow: "FloatingPointOverflow",
  /** Database access conflicts with another connection. */
  DatabaseBusy: "DatabaseBusy",
  /** Database access conflicts with an active operation or shared-cache lock. */
  DatabaseLocked: "DatabaseLocked",
  /** A write requires a writable database connection. */
  ReadOnlyConnection: "ReadOnlyConnection",
  /** The database requires explicit migration before the requested operation. */
  MigrationRequired: "MigrationRequired",
  /** The database schema does not satisfy the runtime's format requirements. */
  DatabaseSchemaMismatch: "DatabaseSchemaMismatch",
  /** A read-only open requires an initialized database. */
  DatabaseUninitialized: "DatabaseUninitialized",
  /** The database could not be opened or created at the requested location. */
  DatabaseOpenFailed: "DatabaseOpenFailed",
  /** Database creation encountered an existing destination. */
  DatabaseAlreadyExists: "DatabaseAlreadyExists",
  /** An operation requiring one result table produced no result tables. */
  NoResultTables: "NoResultTables",
  /** An operation requiring one result table produced more than one result table. */
  MultipleResultTables: "MultipleResultTables",
  /** Query execution or result fetching stopped after cancellation. */
  QueryCancelled: "QueryCancelled",
  /** Query execution or result fetching exceeded its deadline. */
  DeadlineExceeded: "DeadlineExceeded",
  /** The requested driver handle has been closed or consumed. */
  ClosedHandle: "ClosedHandle",
  /** The transaction does not have a savepoint with the requested name. */
  UnknownSavepoint: "UnknownSavepoint",
  /** A named savepoint must be released from the top of the transaction stack. */
  SavepointOrder: "SavepointOrder",
  /** The requested savepoint handle has been closed. */
  ClosedSavepoint: "ClosedSavepoint",
  /** The native runtime could not complete an operation because of an internal panic. */
  NativePanic: "NativePanic",
} as const);

/**
 * A known error detail or an identifier supplied by a newer runtime.
 *
 * Known values retain editor completion without rejecting unknown strings.
 */
export type VelrErrorDetail =
  (typeof VelrErrorDetail)[keyof typeof VelrErrorDetail] | (string & {});
