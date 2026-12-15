export interface CsvOptions {
  /** Common field delimiter. With file inputs, the default is header detection. */
  delimiter?: string;
  /**
   * Separator within array and label fields. Defaults to semicolon and must
   * differ from the field delimiter.
   */
  arrayDelimiter?: string;
  /** Cache and buffer budget. Defaults to 512 MiB. Minimum 1 MiB. */
  memoryBytes?: number;
  /** Input buffer and maximum field size. Defaults to 4 MiB. Minimum 1 KiB. */
  readBufferBytes?: number;
  /** Maximum total skipped entries. Defaults to 1,000. Zero rejects any skips. */
  badTolerance?: number;
  /** Keep the first node with a given ID within its source group. Defaults to false. */
  skipDuplicateNodes?: boolean;
  /** Skip relationships whose endpoints are missing. Defaults to false. */
  skipBadRelationships?: boolean;
  /** Path for diagnostics, distinct from the database and inputs. */
  reportFile?: string;
  /** Replace the destination after successful validation. Close all connections first. */
  overwrite?: boolean;
}

export type CsvImportOptions = CsvOptions & (
  | { files: readonly string[]; manifest?: never }
  | { manifest: string; files?: never }
);

export interface ImportReport {
  /** Absolute path of the published database. */
  destination: string;
  nodes: number | bigint;
  relationships: number | bigint;
  properties: number | bigint;
  skipped: number | bigint;
  skippedNodes: number | bigint;
  skippedRelationships: number | bigint;
  elapsedMillis: number | bigint;
  /** Diagnostics from operations after the destination was published. */
  warnings: string[];
}

export class VelrImportError extends Error {
  constructor(message: string, options?: ErrorOptions);
}

/** Bulk load local CSV into a Velr database file. Returns after publication. */
export function importCsv(destination: string, options: CsvImportOptions): ImportReport;
