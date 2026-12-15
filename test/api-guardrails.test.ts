import { describe, expect, it, vi } from "vitest";

import {
  Velr, VelrTypeError, type QueryOptions, type QueryParams, type QueryValue, type Savepoint, type VelrTx
} from "../src/index.js";
import type { VelrWorker as WorkerHandle } from "../src/worker/index.js";

const native = process.env.VELR_JS_NATIVE_TESTS === "1";
const typo = { timeout: 5 } as unknown as QueryOptions;

class ApplicationValue {
  constructor(readonly value: number) {}
}

describe.skipIf(!native)("JavaScript driver API guardrails", () => {
  it("rejects unsupported parameter objects in direct queries and row batches", () => {
    using db = Velr.open();
    for (const value of [
      new Date(0), new Map([["a", 1]]), new Uint8Array([1, 2]), new ApplicationValue(1)
    ] as unknown as QueryValue[]) {
      expect(() => db.query("RETURN $value AS value", { params: { value } })).toThrow(VelrTypeError);
      expect(() => db.query("UNWIND $rows AS row RETURN row.value AS value", {
        params: { rows: [{ value }] }
      })).toThrow(VelrTypeError);
    }
    expect(() => db.query("RETURN 1", { params: new Map() as unknown as QueryParams }))
      .toThrow(VelrTypeError);

    const row = Object.assign(Object.create(null), { value: 7 });
    expect(db.query("UNWIND $rows AS row RETURN row.value AS value", { params: { rows: [row] } }))
      .toEqual([{ value: 7 }]);
  });

  it("rejects unknown execution options on connections and transactions", () => {
    using db = Velr.open();
    expect(() => db.run("CREATE (:Typo)", typo)).toThrow(/unknown query option.*timeout/i);
    expect(db.query("MATCH (n:Typo) RETURN count(n) AS count")).toEqual([{ count: 0 }]);
    using tx = db.beginTx();
    expect(() => tx.query("RETURN 1 AS value", typo)).toThrow(VelrTypeError);
    tx.rollback();
    expect(db.query("RETURN 4 AS value", { int64: "string" })).toEqual([{ value: "4" }]);
  });

  it("validates options and parameters before worker serialization changes them", async () => {
    const workerUrl = new URL("../dist/worker/index.js", import.meta.url);
    const rootUrl = new URL("../dist/index.js", import.meta.url);
    const { VelrWorker } = await import(workerUrl.href) as { VelrWorker: typeof WorkerHandle };
    const { VelrTypeError: WorkerTypeError } = await import(rootUrl.href) as typeof import("../src/index.js");
    await using db = await VelrWorker.open();
    await expect(db.query("RETURN 1 AS value", typo)).rejects.toThrow(WorkerTypeError);
    await expect(db.query("RETURN $value AS value", {
      params: { value: new ApplicationValue(5) as unknown as QueryValue }
    })).rejects.toThrow(WorkerTypeError);
    await expect(db.query("UNWIND $rows AS row RETURN row.value AS value", {
      params: { rows: [{ value: new Uint8Array(2) as unknown as QueryValue }] }
    })).rejects.toThrow(WorkerTypeError);
    await expect(db.query("RETURN 4 AS value", {
      signal: new AbortController().signal, int64: "string"
    })).resolves.toEqual([{ value: "4" }]);
  });

  it("binds only the fields used by a projected row map on direct and worker connections", async () => {
    const workerUrl = new URL("../dist/worker/index.js", import.meta.url);
    const { VelrWorker } = await import(workerUrl.href) as { VelrWorker: typeof WorkerHandle };
    using direct = Velr.open();
    await using worker = await VelrWorker.open();

    const shared = { nested: new ApplicationValue(1) };
    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    const row = {
      id: 1,
      ignored: shared,
      aliased: shared,
      skippedFunction: () => 1,
      skippedSymbol: Symbol("unused"),
      skippedCycle: cycle,
      ["__proto__"]: new Date(0)
    };
    const options = { params: { rows: [row] } } as unknown as QueryOptions;
    const insert = "UNWIND $rows AS row WITH row.id AS id CREATE (:ProjectedBinding {id:id}) RETURN id";
    const count = "MATCH (n:ProjectedBinding) RETURN count(n) AS count";

    expect(direct.query(insert, options)).toEqual([{ id: 1 }]);
    const pending = worker.query(insert, options);
    const following = worker.query(count);
    await expect(pending).resolves.toEqual([{ id: 1 }]);
    await expect(following).resolves.toEqual([{ count: 1 }]);
    expect(row.ignored).toBe(shared);
    expect(Object.getPrototypeOf(row)).toBe(Object.prototype);

    const rootUrl = new URL("../dist/index.js", import.meta.url);
    const { VelrTypeError: WorkerTypeError } = await import(rootUrl.href) as typeof import("../src/index.js");
    await using tx = await worker.beginTx();
    await expect(tx.query(insert, options)).resolves.toEqual([{ id: 1 }]);
    for (const field of ["aliased", "__proto__", "skippedFunction", "skippedSymbol"]) {
      await expect(tx.query(`UNWIND $rows AS row WITH row.${field} AS value RETURN value`, options))
        .rejects.toMatchObject({ name: "VelrTypeError", message: expect.stringContaining(`parameter row 0.${field}`) });
    }
    const wholeRow = "UNWIND $rows AS row RETURN row AS value";
    expect(() => direct.query(wholeRow, options)).toThrow(VelrTypeError);
    await expect(tx.query(wholeRow, options)).rejects.toThrow(WorkerTypeError);
    await expect(tx.query("UNWIND $rows AS row WITH row.id AS id RETURN id, $other AS value", {
      params: { rows: [row], other: shared } as unknown as QueryParams
    })).rejects.toThrow(WorkerTypeError);
    await tx.rollback();

    const controller = new AbortController();
    controller.abort();
    await expect(worker.query(insert, { ...options, signal: controller.signal }))
      .rejects.toMatchObject({ stopReason: "cancelled" });
    await expect(worker.query(count)).resolves.toEqual([{ count: 1 }]);
  });

  it("rejects asynchronous transaction callbacks and rolls back thenable results", () => {
    using db = Velr.open();
    const work = (tx: VelrTx) => tx.run("CREATE (:ShouldRollback)");

    expect(() => db.transaction(async (tx) => work(tx))).toThrow(VelrTypeError);
    expect(() => db.transaction((tx) => {
      work(tx);
      return Promise.reject(new Error("asynchronous callback failure"));
    })).toThrow(VelrTypeError);
    const thenable = { then: () => { throw new Error("unexpected thenable execution"); } };
    expect(() => db.transaction((tx) => {
      work(tx);
      return thenable;
    })).toThrow(VelrTypeError);
    expect(db.query("MATCH (n:ShouldRollback) RETURN count(n) AS count")).toEqual([{ count: 0 }]);
    expect(db.transaction((tx) => tx.query("RETURN 3 AS value"))).toEqual([{ value: 3 }]);
  });

  it.each(["withSavepoint", "withSavepointNamed"] as const)(
    "%s rejects async callbacks and rolls back thenable results",
    (method) => {
      using db = Velr.open();
      using tx = db.beginTx();
      const withSavepoint = <T>(fn: (savepoint: Savepoint) => T): T =>
        method === "withSavepoint" ? tx.withSavepoint(fn) : tx.withSavepointNamed("scope", fn);
      const create = vi.spyOn(tx, method === "withSavepoint" ? "savepoint" : "savepointNamed");
      tx.run("CREATE (:GuardedSavepoint {k:'outer'})");

      let callbackRan = false;
      expect(() => withSavepoint(async () => {
        callbackRan = true;
      })).toThrow(VelrTypeError);
      expect(callbackRan).toBe(false);
      expect(create).not.toHaveBeenCalled();

      const then = vi.fn();
      expect(() => withSavepoint(() => {
        tx.run("CREATE (:GuardedSavepoint {k:'thenable'})");
        return { then };
      })).toThrow(VelrTypeError);
      expect(then).not.toHaveBeenCalled();
      expect(() => withSavepoint(() => {
        tx.run("CREATE (:GuardedSavepoint {k:'promise'})");
        return Promise.reject(new Error("rejected savepoint result"));
      })).toThrow(VelrTypeError);
      if (method === "withSavepointNamed") {
        expect(() => tx.rollbackTo("scope")).toThrow(/no such savepoint/);
      }

      const result = {};
      expect(withSavepoint((savepoint) => {
        tx.run("CREATE (:GuardedSavepoint {k:'after'})");
        savepoint.release();
        return result;
      })).toBe(result);
      tx.commit();
      expect(db.query("MATCH (n:GuardedSavepoint) RETURN n.k AS value ORDER BY value"))
        .toEqual([{ value: "after" }, { value: "outer" }]);
    }
  );

  it("rejects invalid explain indexes with a driver error", () => {
    using db = Velr.open();
    using trace = db.explain("RETURN 1 AS value");
    for (const invalid of [undefined, -1, 0.5, Infinity, "0"] as unknown as number[]) {
      expect(() => trace.stepCount(invalid)).toThrow(VelrTypeError);
      expect(() => trace.statementCount(0, invalid)).toThrow(VelrTypeError);
      expect(() => trace.sqlitePlanDetail(0, 0, 0, invalid)).toThrow(VelrTypeError);
    }
    expect(trace.stepCount(0)).toEqual(expect.any(Number));
  });
});
