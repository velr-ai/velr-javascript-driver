export interface Diagnostic {
  code: string;
  /** RFC 6901 JSON Pointer. An empty path refers to the entire document. */
  path: string;
  message: string;
}

/** Integer values outside JavaScript's safe integer range use bigint. */
export type OntologyValue = null | boolean | number | bigint | string | OntologyValue[] | { [key: string]: OntologyValue };

export interface ValidationReport {
  model: { [key: string]: OntologyValue } | null;
  diagnostics: Diagnostic[];
}

/** JSON-serializable review record. Preserve every field when storing a plan. */
export interface OntologyPlan {
  format: number;
  source: string;
  snapshot: string | null;
  model_id: string | null;
  model_version: string | null;
  options: { enforce_structure: boolean };
  statements: string[];
  diagnostics: Diagnostic[];
  notes: Diagnostic[];
}

interface CatalogCell {
  asJs(): unknown;
}

interface CatalogTable {
  collect<T>(map: (row: readonly CatalogCell[], index: number) => T): T[];
  close(): void;
}

interface CatalogReader {
  execOne(query: string): CatalogTable;
}

interface SchemaTransaction extends CatalogReader {
  run(statement: string): void;
}

/** The synchronous Velr connection used to apply plans. */
export interface OntologyDatabase extends CatalogReader {
  transaction<T>(callback: (tx: SchemaTransaction) => T): T;
}

export type PlanOptions = { enforceStructure?: boolean } & (
  | { db?: CatalogReader; snapshot?: never }
  | { snapshot?: string; db?: never }
);

export interface ApplyReport {
  /** Number of schema statements committed to the database. */
  applied: number;
}

export class VelrOntologyError extends Error {
  constructor(code: string, message: string, options?: ErrorOptions);
  readonly code: string;
}

/** Validate Ontology Graph Spec YAML or JSON without opening a database. */
export function validate(source: string): ValidationReport;

/** Preview statements offline or compare the ontology to an existing catalog. */
export function plan(source: string, options?: PlanOptions): OntologyPlan;

/** Recheck the reviewed plan against a writable connection and apply it atomically. */
export function apply(db: OntologyDatabase, reviewedPlan: OntologyPlan): ApplyReport;
