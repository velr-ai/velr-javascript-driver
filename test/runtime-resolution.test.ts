import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, expect, it, vi } from "vitest";

import { resolveRuntime } from "../src/runtime/resolve.js";

vi.mock("node:module", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:module")>(),
  createRequire: () => ({
    resolve: () => { throw new Error("optional runtime package is absent"); }
  })
}));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it("requires an explicit path to use a runtime in the caller's checkout", () => {
  const project = mkdtempSync(join(tmpdir(), "velr-js-runtime-resolution-"));
  try {
    mkdirSync(join(project, "rust", "velr-ffi"), { recursive: true });
    mkdirSync(join(project, "target", "debug"), { recursive: true });
    writeFileSync(join(project, "Cargo.toml"), "");
    writeFileSync(join(project, "rust", "velr-ffi", "Cargo.toml"), "");
    const name = process.platform === "darwin" ? "libvelrc.dylib"
      : process.platform === "win32" ? "velrc.dll"
      : "libvelrc.so";
    const libraryPath = join(project, "target", "debug", name);
    writeFileSync(libraryPath, "");
    vi.spyOn(process, "cwd").mockReturnValue(project);
    vi.stubEnv("VELR_NATIVE_LIBRARY", undefined);
    vi.stubEnv("VELR_LIB", undefined);
    expect(() => resolveRuntime()).toThrow("Unable to locate the Velr native runtime");

    vi.stubEnv("VELR_NATIVE_LIBRARY", libraryPath);
    expect(resolveRuntime()).toEqual({ libraryPath, source: "env" });
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
});
