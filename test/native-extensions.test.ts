import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { Velr, VelrTypeError, type OpenOptions } from "../src/index.js";

describe("native extensions", () => {
  it("rejects unsafe descriptor values before opening a native connection", () => {
    const path = join(tmpdir(), "libvelr_gds");
    expect(() => Velr.open(null, { extensions: [{ path: "gds", memoryLimitBytes: 1 }] }))
      .toThrow(VelrTypeError);
    expect(() => Velr.open(null, { extensions: [{ path: `${path}\0`, memoryLimitBytes: 1 }] }))
      .toThrow(VelrTypeError);
    expect(() => Velr.open(null, { extensions: [{ path, memoryLimitBytes: 0 }] }))
      .toThrow(VelrTypeError);
  });

  const library = process.env.VELR_GDS_LIBRARY;

  it.skipIf(!library)("exposes GDS only on connections that opt in", () => {
    const options: OpenOptions = { extensions: [{ path: library!, memoryLimitBytes: 64 * 1024 * 1024 }] };
    const directory = mkdtempSync(join(tmpdir(), "velr-js-gds-"));
    const path = join(directory, "gds.db");
    try {
      using writer = Velr.open(path, options);
      writer.run("CREATE (:Station)-[:ROUTE]->(:Station)");
      expect(writer.query("RETURN gds.version() AS version")[0]?.version).toEqual(expect.any(String));

      using reader = Velr.openReadonly(path, options);
      expect(reader.query("CALL gds.graph.project('routes', 'Station', 'ROUTE') YIELD nodeCount RETURN nodeCount"))
        .toEqual([{ nodeCount: 2 }]);

      using independent = Velr.openReadonly(path, options);
      expect(independent.query("CALL gds.graph.exists('routes') YIELD exists RETURN exists"))
        .toEqual([{ exists: false }]);

      using plain = Velr.openReadonly(path);
      expect(() => plain.query("RETURN gds.version() AS version")).toThrow();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it.skipIf(!library)("registers a serializable descriptor for workers", async () => {
    const built = new URL("../dist/worker/index.js", import.meta.url);
    const { VelrWorker } = await import(built.href) as typeof import("../src/worker/index.js");
    class ExtensionWithAccessors {
      get path(): string { return library!; }
      get memoryLimitBytes(): number { return 64 * 1024 * 1024; }
    }
    const options: OpenOptions = { extensions: [new ExtensionWithAccessors()] };
    await using worker = await VelrWorker.open(null, options);
    expect((await worker.query("RETURN gds.version() AS version"))[0]?.version).toEqual(expect.any(String));
    await expect(VelrWorker.open(null, { extensions: [{ path: "gds", memoryLimitBytes: 1 }] }))
      .rejects.toThrow("native extension path must be absolute");
  });
});
