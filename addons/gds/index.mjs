import { resolveAddon } from "./native.mjs";

export const DEFAULT_MEMORY_LIMIT_BYTES = 512 * 1024 * 1024;

/** Registers Graph Data Science procedures on each connection that uses this descriptor. */
export class Gds {
  constructor({ memoryLimitBytes = DEFAULT_MEMORY_LIMIT_BYTES } = {}) {
    if (!Number.isSafeInteger(memoryLimitBytes) || memoryLimitBytes <= 0) {
      throw new TypeError("GDS memory limit must be a positive safe integer in bytes");
    }
    this.path = resolveAddon("gds", {
      darwin: "libvelr_gds.dylib",
      linux: "libvelr_gds.so",
      win32: "velr_gds.dll"
    });
    this.memoryLimitBytes = memoryLimitBytes;
    Object.freeze(this);
  }
}
