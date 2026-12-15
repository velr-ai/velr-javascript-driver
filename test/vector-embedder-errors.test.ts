import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { Velr, type VectorEmbedder } from "../src/index.js";

const index = `
  CREATE VECTOR INDEX documentEmbedding
  FOR (n:Doc) ON EACH [n.body]
  OPTIONS {indexConfig: {dimensions: 2, metric: 'cosine', embedder: 'example'}}
`;
const insert = "CREATE (:Doc {body: 'write that needs an embedding'})";
const count = "MATCH (n:Doc) RETURN count(n) AS count";
const successfulEmbedder: VectorEmbedder = (inputs) => inputs.map(() => [1, 0]);

const failures = [
  {
    name: "callback error",
    embedder: () => { throw new Error("embedding service unavailable"); },
    message: "embedding service unavailable"
  },
  {
    name: "unprintable callback error",
    embedder: () => { throw Object.create(null); },
    message: "vector embedder callback failed"
  },
  {
    name: "wrong dimensions",
    embedder: (inputs) => inputs.map(() => [1, 2, 3]),
    message: "returned 3 dimensions for input 0; expected 2"
  },
  {
    name: "non-finite output",
    embedder: (inputs) => inputs.map(() => [NaN, 1]),
    message: "returned a non-finite value for input 0 at dimension 0"
  }
] satisfies { name: string; embedder: VectorEmbedder; message: string }[];

describe.skipIf(process.env.VELR_JS_NATIVE_FEATURE_TESTS !== "1")("vector embedder failures", () => {
  it.each(failures)("rolls back a synchronous write after $name", ({ embedder, message }) => {
    const dir = mkdtempSync(join(tmpdir(), "velr-js-embedder-"));
    try {
      using db = Velr.open(join(dir, "graph.db"));
      db.registerVectorEmbedder("example", embedder);
      db.run(index);

      expect(() => db.run(insert)).toThrow(message);
      expect(db.query(count)).toEqual([{ count: 0 }]);

      db.registerVectorEmbedder("example", successfulEmbedder);
      db.run(insert);
      expect(db.query(count)).toEqual([{ count: 1 }]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each(failures)("rolls back a worker write after $name", async ({ embedder, message }) => {
    const workerUrl = new URL("../dist/worker/index.js", import.meta.url);
    const { VelrWorker } = await import(workerUrl.href) as typeof import("../src/worker/index.js");
    const dir = mkdtempSync(join(tmpdir(), "velr-js-worker-embedder-"));
    try {
      await using db = await VelrWorker.open(join(dir, "graph.db"));
      await db.registerVectorEmbedder("example", async (inputs) => embedder(inputs));
      await db.run(index);

      await expect(db.run(insert)).rejects.toThrow(message);
      expect(await db.query(count)).toEqual([{ count: 0 }]);

      await db.registerVectorEmbedder("example", successfulEmbedder);
      await db.run(insert);
      expect(await db.query(count)).toEqual([{ count: 1 }]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
