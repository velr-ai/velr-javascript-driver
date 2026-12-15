import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

import { VelrError } from "../errors.js";

const require = createRequire(import.meta.url);

export interface RuntimeResolution {
  readonly libraryPath: string;
  readonly source: "env" | "package" | "vendor";
}

function platformLibraryNames(): readonly string[] {
  if (process.platform === "darwin") return ["libvelrc.dylib", "velrc.dylib"];
  if (process.platform === "win32") return ["velrc.dll"];
  return ["libvelrc.so", "velrc.so"];
}

function runtimePackageNames(): readonly string[] {
  if (process.platform === "darwin" && process.arch === "arm64") {
    return ["@velr-ai/runtime-darwin-arm64"];
  }
  if (process.platform === "darwin" && process.arch === "x64") {
    return ["@velr-ai/runtime-darwin-x64"];
  }
  if (process.platform === "win32" && process.arch === "x64") {
    return ["@velr-ai/runtime-win32-x64-msvc"];
  }
  if (process.platform === "linux" && process.arch === "x64") {
    return ["@velr-ai/runtime-linux-x64-gnu"];
  }
  if (process.platform === "linux" && process.arch === "arm64") {
    return ["@velr-ai/runtime-linux-arm64-gnu"];
  }
  return [];
}

function candidateLibraryPaths(root: string): string[] {
  const names = platformLibraryNames();
  return [
    ...names.map((name) => join(root, "vendor", name)),
    ...names.map((name) => join(root, "_vendor", name)),
    ...names.map((name) => join(root, "prebuilt", name)),
    ...names.map((name) => join(root, name))
  ];
}

function firstExisting(paths: readonly string[]): string | null {
  for (const path of paths) {
    if (existsSync(path)) return path;
  }
  return null;
}

function resolvePackageRuntime(): RuntimeResolution | null {
  for (const packageName of runtimePackageNames()) {
    try {
      const packageJson = require.resolve(`${packageName}/package.json`);
      const root = dirname(packageJson);
      const libraryPath = firstExisting(candidateLibraryPaths(root));
      if (libraryPath) return { libraryPath, source: "package" };
    } catch {
      // Optional runtime packages are intentionally absent on other platforms.
    }
  }
  return null;
}

function resolveLocalVendorRuntime(): RuntimeResolution | null {
  const here = dirname(fileURLToPath(import.meta.url));
  const root = [here, resolve(here, ".."), resolve(here, "..", "..")]
    .find((candidate) => existsSync(join(candidate, "package.json")));
  if (!root) return null;

  const libraryPath = firstExisting(
    ["vendor", "_vendor"].flatMap((folder) => platformLibraryNames().map((name) => join(root, folder, name)))
  );
  return libraryPath ? { libraryPath, source: "vendor" } : null;
}

export function resolveRuntime(): RuntimeResolution {
  const envPath = process.env.VELR_NATIVE_LIBRARY ?? process.env.VELR_LIB;
  if (envPath) {
    const libraryPath = resolve(envPath);
    if (!existsSync(libraryPath)) {
      throw new VelrError(
        `Velr native library from VELR_NATIVE_LIBRARY/VELR_LIB does not exist: ${libraryPath}`
      );
    }
    return { libraryPath, source: "env" };
  }

  const resolution = resolvePackageRuntime() ?? resolveLocalVendorRuntime();
  if (resolution) return resolution;

  const packageHint = runtimePackageNames().join(", ") || "<no package for this platform>";
  throw new VelrError(
    [
      "Unable to locate the Velr native runtime.",
      `Platform: ${process.platform}/${process.arch}`,
      `Expected optional runtime package: ${packageHint}`,
      "You can also set VELR_NATIVE_LIBRARY to an explicit libvelrc/velrc path."
    ].join("\n")
  );
}
