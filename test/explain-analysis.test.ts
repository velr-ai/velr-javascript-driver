import { describe, expect, it } from "vitest";

import { Velr } from "../src/index.js";
import type { VelrWorker as WorkerHandle } from "../src/worker/index.js";

const native = process.env.VELR_JS_NATIVE_TESTS === "1";
const names = "MATCH (n:Explained) RETURN n.name AS name ORDER BY name";

describe.skipIf(!native)("native plan diagnostics and procedures", () => {
  it("returns write plans without keeping scratch writes in autocommit or a transaction", () => {
    using db = Velr.open();
    db.run("CREATE (:Explained {name:'original'})");

    {
      using trace = db.explainAnalyze("MATCH (n:Explained) SET n.name = 'changed'");
      expect(trace.snapshot()[0]?.steps.length).toBeGreaterThan(0);
    }
    db.run("EXPLAIN ANALYZE CREATE (:Explained {name:'raw'})");
    expect(db.query(names)).toEqual([{ name: "original" }]);

    {
      using tx = db.beginTx();
      tx.run("CREATE (:Explained {name:'committed'})");
      {
        using trace = tx.explainAnalyze("MATCH (n:Explained) DELETE n");
        expect(trace.snapshot()[0]?.steps.length).toBeGreaterThan(0);
      }
      expect(tx.query(names)).toEqual([{ name: "committed" }, { name: "original" }]);
      tx.commit();
    }
    expect(db.query(names)).toEqual([{ name: "committed" }, { name: "original" }]);
  });

  it("preserves explain rollback through the worker and its explicit transactions", async () => {
    const workerUrl = new URL("../dist/worker/index.js", import.meta.url);
    const { VelrWorker } = await import(workerUrl.href) as { VelrWorker: typeof WorkerHandle };
    await using db = await VelrWorker.open();
    {
      await using trace = await db.explainAnalyze("CREATE (:Explained {name:'autocommit'})");
      expect((await trace.snapshot())[0]?.steps.length).toBeGreaterThan(0);
    }
    {
      await using tx = await db.beginTx();
      await tx.run("CREATE (:Explained {name:'committed'})");
      {
        await using trace = await tx.explainAnalyze("CREATE (:Explained {name:'analyzed'})");
        expect((await trace.snapshot())[0]?.steps.length).toBeGreaterThan(0);
      }
      await tx.commit();
    }
    await expect(db.query(names)).resolves.toEqual([{ name: "committed" }]);
  });

  it("accepts wildcard yield for standalone procedure calls and explicit yields in pipelines", () => {
    using db = Velr.open();
    db.run("CREATE (:Yielded)");

    expect(db.query("CALL db.labels() YIELD *")).toEqual([{ label: "Yielded" }]);
    expect(db.query("CALL db.labels() YIELD label RETURN label")).toEqual([{ label: "Yielded" }]);
    expect(() => db.query("CALL db.labels() YIELD * RETURN label")).toThrow(/yield items/i);
  });
});
