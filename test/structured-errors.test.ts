import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import { Velr, VelrError, VelrQueryError, VelrStateError, VelrErrorCategory, VelrErrorDetail } from "../src/index.js";
import { decodeErrorDetails, detailsFromWire, nativeError } from "../src/errors.js";

const payload = {
  version: 1, category: "ConstraintVerificationFailed", detail: "DeleteConnectedNode", phase: "runtime",
  message: "The node has relationships.", hint: "Use DETACH DELETE.", position: { line: 2, column: 8 },
  retryable: false, sqlite_errorcode: 1555, sqlite_errorname: "SQLITE_CONSTRAINT_PRIMARYKEY"
};

describe("structured error contract", () => {
  it("preserves message, numeric status, cause, and immutable diagnostic fields", () => {
    const cause = new Error("original cause");
    const details = decodeErrorDetails(payload)!;
    const error = nativeError("complete diagnostic\nwith source guidance", { code: -4, details, cause });
    expect(error).toBeInstanceOf(VelrError);
    expect(error).toBeInstanceOf(VelrQueryError);
    expect(error.message).toBe("complete diagnostic\nwith source guidance");
    expect(error.cause).toBe(cause);
    expect(error.category).toBe("ConstraintVerificationFailed");
    expect(error.detail).toBe(VelrErrorDetail.DeleteConnectedNode);
    expect(error.report).toBe(error.message);
    expect(error.explanation).toBe(payload.message);
    expect(error.position).toEqual({ line: 2, column: 8 });
    expect(error.details?.sqliteErrorCode).toBe(1555);
    expect(Object.isFrozen(error.details)).toBe(true);
    expect(Object.isFrozen(error.position)).toBe(true);
    expect(detailsFromWire(structuredClone(error.details))).toEqual(error.details);
  });

  it("keeps legacy, unknown-version, and stop-code behavior without parsing messages", () => {
    expect(decodeErrorDetails({ ...payload, version: 2 })).toBeUndefined();
    expect(new VelrError("SyntaxError at compile time: UndefinedVariable").category).toBeNull();
    expect(new VelrError("deadline", { code: -6 }).stopReason).toBe("deadline_exceeded");
    expect(new VelrError("deadline", { code: -6 }).category).toBe("DeadlineExceeded");
    expect(new VelrError("cancelled", { code: -5 }).stopReason).toBe("cancelled");
    expect(new VelrError("ordinary error").retryable).toBe(false);
    expect(new VelrError("stopped", { code: -5, details: decodeErrorDetails({ ...payload, retryable: true }) }).retryable).toBe(false);
    expect(decodeErrorDetails({ ...payload, position: { line: 0, column: 1 } })?.position).toBeNull();
  });

  it("classifies local state without a fabricated native status", () => {
    const error = new VelrStateError("table closed");
    expect(error.category).toBe("HandleState");
    expect(error.code).toBeUndefined();
    expect(error).toBeInstanceOf(VelrError);
    expect(nativeError("state", { code: -3, details: decodeErrorDetails({ ...payload, category: "HandleState" }) }))
      .toBeInstanceOf(VelrStateError);
  });
});

const native = process.env.VELR_JS_NATIVE_TESTS === "1";
describe.skipIf(!native)("native structured failures", () => {
  it("retains metadata through query, constraint, and closed-handle paths", () => {
    const db = Velr.open(null);
    try {
      let failure: unknown;
      try { db.run("RETURN missing"); } catch (error) { failure = error; }
      expect(failure).toBeInstanceOf(VelrQueryError);
      expect(failure).toBeInstanceOf(VelrError);
      expect(failure).toMatchObject({ name: "VelrQueryError", category: VelrErrorCategory.SyntaxError,
        detail: VelrErrorDetail.UndefinedVariable, phase: "compile", code: -4 });
      expect((failure as VelrError).report).toBe((failure as VelrError).message);
      expect((failure as VelrError).explanation).toBe((failure as VelrError).details?.message);
      db.run("CREATE (:Left)-[:LINK]->(:Right)");
      let constraint: unknown;
      try { db.run("MATCH (n:Left) DELETE n"); } catch (error) { constraint = error; }
      expect(constraint).toBeInstanceOf(VelrQueryError);
      expect(constraint).toMatchObject({ category: VelrErrorCategory.ConstraintVerificationFailed,
        detail: VelrErrorDetail.DeleteConnectedNode });
      const deferred = db.execOne("UNWIND [1, 0] AS n RETURN 1 / n AS value");
      try {
        let lazy: unknown;
        try { deferred.collect(); } catch (error) { lazy = error; }
        expect(lazy).toBeInstanceOf(VelrQueryError);
        expect(lazy).toBeInstanceOf(VelrError);
        expect(lazy).toMatchObject({ category: VelrErrorCategory.ArithmeticError,
          detail: VelrErrorDetail.DivisionByZero, phase: "runtime", code: -4 });
        expect((lazy as VelrError).report).toBe((lazy as VelrError).message);
        expect((lazy as VelrError).explanation).toBe((lazy as VelrError).details?.message);
      } finally { deferred.close(); }
      const table = db.execOne("RETURN 1");
      table.close();
      expect(() => table.columnCount()).toThrow(expect.objectContaining({ category: "HandleState" }));
      expect(db.query("RETURN 1 AS value")).toEqual([{ value: 1 }]);
    } finally { db.close(); }
  });
});


describe.skipIf(!native)("built worker error transport", () => {
  it("retains public prototypes, structured fields and lazy-read failures across the worker", async () => {
    const entry = new URL("../dist/worker/index.js", import.meta.url);
    const rootEntry = new URL("../dist/index.js", import.meta.url);
    const worker = await import(entry.href);
    const root = await import(rootEntry.href);
    const db = await worker.VelrWorker.open(null);
    try {
      let failure: unknown;
      try { await db.run("RETURN missing"); } catch (error) { failure = error; }
      expect(failure).toBeInstanceOf(root.VelrError);
      expect(failure).toBeInstanceOf(root.VelrQueryError);
      expect(failure).toMatchObject({ name: "VelrQueryError", category: root.VelrErrorCategory.SyntaxError,
        detail: root.VelrErrorDetail.UndefinedVariable, phase: "compile", code: -4 });
      expect((failure as VelrError).report).toBe((failure as VelrError).message);
      expect((failure as VelrError).explanation).toBe((failure as VelrError).details?.message);
      const table = await db.execOne("UNWIND [1, 0] AS n RETURN 1 / n AS value");
      try {
        const rows = await table.rows();
        let lazy: unknown;
        try { while (await rows.next()) { /* Fetch until the deferred failure. */ } } catch (error) { lazy = error; }
        expect(lazy).toBeInstanceOf(root.VelrError);
        expect(lazy).toBeInstanceOf(root.VelrQueryError);
        expect(lazy).toMatchObject({ name: "VelrQueryError", category: root.VelrErrorCategory.ArithmeticError,
          detail: root.VelrErrorDetail.DivisionByZero, phase: "runtime", code: -4 });
        expect((lazy as VelrError).report).toBe((lazy as VelrError).message);
        expect((lazy as VelrError).explanation).toBe((lazy as VelrError).details?.message);
      } finally { await table.close(); }
      const invalidated = await db.execOne("RETURN 1");
      await db.close();
      let state: unknown;
      try { await invalidated.columnCount(); } catch (error) { state = error; }
      expect(state).toBeInstanceOf(root.VelrStateError);
      expect(state).toMatchObject({ category: "HandleState" });
    } finally { await db.close(); }
  });

  it("shares CommonJS error constructors with the CommonJS root entry", async () => {
    const require = createRequire(import.meta.url);
    const root = require("../dist/index.cjs");
    const worker = require("../dist/worker/index.cjs");
    const db = await worker.VelrWorker.open(null);
    try {
      let failure: unknown;
      try { await db.run("RETURN missing"); } catch (error) { failure = error; }
      expect(failure).toBeInstanceOf(root.VelrError);
      expect(failure).toBeInstanceOf(root.VelrQueryError);
      expect(failure).toMatchObject({ name: "VelrQueryError", category: root.VelrErrorCategory.SyntaxError,
        detail: root.VelrErrorDetail.UndefinedVariable, code: -4 });
      expect((failure as VelrError).report).toBe((failure as VelrError).message);
      expect((failure as VelrError).explanation).toBe((failure as VelrError).details?.message);
      const table = await db.execOne("UNWIND [1, 0] AS n RETURN 1 / n AS value");
      try {
        const rows = await table.rows();
        let lazy: unknown;
        try { while (await rows.next()) { /* Fetch until the deferred failure. */ } } catch (error) { lazy = error; }
        expect(lazy).toBeInstanceOf(root.VelrError);
        expect(lazy).toBeInstanceOf(root.VelrQueryError);
        expect(lazy).toMatchObject({ category: root.VelrErrorCategory.ArithmeticError,
          detail: root.VelrErrorDetail.DivisionByZero, code: -4 });
        expect((lazy as VelrError).report).toBe((lazy as VelrError).message);
        expect((lazy as VelrError).explanation).toBe((lazy as VelrError).details?.message);
      } finally { await table.close(); }
    } finally { await db.close(); }
  });

});
