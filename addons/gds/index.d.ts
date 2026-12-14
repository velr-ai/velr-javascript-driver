import type { Extension } from "@velr-ai/velr";

/** The default per-connection GDS budget of 512 MiB. */
export const DEFAULT_MEMORY_LIMIT_BYTES: number;

/** Options for enabling Graph Data Science on a Velr connection. */
export interface GdsOptions {
  /** Positive memory budget in bytes for projections and algorithm work. */
  readonly memoryLimitBytes?: number;
}

/** A descriptor for enabling Graph Data Science on a Velr connection. */
export class Gds implements Extension {
  /** Absolute path to the native GDS library selected for this platform. */
  readonly path: string;
  /** Memory budget, in bytes, used for each connection. */
  readonly memoryLimitBytes: number;
  /** Resolve the installed native GDS library and set the per-connection budget. */
  constructor(options?: GdsOptions);
}
