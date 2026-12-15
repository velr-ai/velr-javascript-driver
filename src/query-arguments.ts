import type { QueryValue } from "./types.js";

export function isQueryMap(value: unknown): value is { readonly [key: string]: QueryValue } {
  if (value === null || typeof value !== "object") return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

export function invalidQueryOption(options: object | null | undefined, worker = false): string | undefined {
  if (options == null) return;
  if (typeof options !== "object" || Array.isArray(options)) return "query options must be an object";
  for (const key of Object.keys(options)) {
    switch (key) {
      case "params": case "timeoutMs": case "maxResultRows":
      case "int64": case "parseJson": case "decodeText":
        continue;
      case "signal":
        if (worker) continue;
        break;
    }
    return `unknown query option "${key}"`;
  }
}

// Structured cloning cannot carry functions or symbols, and can erase custom
// prototypes before the worker validates the value.
export function containsUnsupportedParameterValue(value: unknown, seen: WeakSet<object>): boolean {
  if (typeof value === "function" || typeof value === "symbol") return true;
  if (value === null || typeof value !== "object" || seen.has(value)) return false;
  if (!Array.isArray(value) && !isQueryMap(value)) return true;
  seen.add(value);
  for (const nested of Array.isArray(value) ? value : Object.values(value)) {
    if (containsUnsupportedParameterValue(nested, seen)) return true;
  }
  return false;
}
