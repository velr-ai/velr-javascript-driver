import { describe, expect, it } from "vitest";
import { VelrError, VelrQueryError, VelrStateError, VelrErrorCategory, VelrErrorDetail } from "../src/index.js";
import { decodeErrorDetails, nativeError } from "../src/errors.js";

function details(category: string, kind: string | null = "query", detail = "FutureDetail") {
  return decodeErrorDetails({
    version: 1, kind, category, detail, message: "Short explanation.",
    position: { line: 2, column: 8 }, retryable: false,
  });
}

describe("error API ergonomics", () => {
  it("keeps constant values literal and immutable without rejecting future identifiers", () => {
    expect(VelrErrorCategory.ConstraintVerificationFailed).toBe("ConstraintVerificationFailed");
    expect(VelrErrorDetail.DeleteConnectedNode).toBe("DeleteConnectedNode");
    expect(Object.isFrozen(VelrErrorCategory)).toBe(true);
    expect(Object.isFrozen(VelrErrorDetail)).toBe(true);
    const future = nativeError("report", { details: details("FutureCategory") });
    expect(future.category).toBe("FutureCategory");
    expect(future.detail).toBe("FutureDetail");
    expect(future).toBeInstanceOf(VelrQueryError);
  });

  it("groups all classified Cypher families while preserving the base class", () => {
    for (const category of [
      VelrErrorCategory.SyntaxError, VelrErrorCategory.SemanticError, VelrErrorCategory.TypeError,
      VelrErrorCategory.ArgumentError, VelrErrorCategory.ParameterMissing,
      VelrErrorCategory.ProcedureNotFound, VelrErrorCategory.ProcedureError,
      VelrErrorCategory.EntityNotFound, VelrErrorCategory.ConstraintVerificationFailed,
      VelrErrorCategory.ArithmeticError,
    ]) {
      const error = nativeError("Unrelated report", { code: -4, details: details(category) });
      expect(error, category).toBeInstanceOf(VelrQueryError);
      expect(error).toBeInstanceOf(VelrError);
      expect(error.code).toBe(-4);
    }
  });

  it("does not classify operational failures as Cypher errors", () => {
    for (const category of [
      VelrErrorCategory.DatabaseBusy, VelrErrorCategory.ReadOnlyError,
      VelrErrorCategory.DatabaseStateError, VelrErrorCategory.HandleState,
      VelrErrorCategory.IOError, VelrErrorCategory.ResultError, VelrErrorCategory.InternalError,
      VelrErrorCategory.QueryCancelled, VelrErrorCategory.DeadlineExceeded,
    ]) {
      const error = nativeError("SyntaxError at compile time: UnknownFunction", {
        code: -4, details: details(category),
      });
      expect(error, category).not.toBeInstanceOf(VelrQueryError);
      expect(error).toBeInstanceOf(VelrError);
      if (category === VelrErrorCategory.HandleState) expect(error).toBeInstanceOf(VelrStateError);
    }
    expect(nativeError("report", { details: details(VelrErrorCategory.ArgumentError, "argument") }))
      .not.toBeInstanceOf(VelrQueryError);
    expect(nativeError("report", { details: details("FutureCategory", "state") }))
      .not.toBeInstanceOf(VelrQueryError);
  });

  it("gives stop statuses priority over optional query metadata", () => {
    for (const [code, reason] of [[-5, "cancelled"], [-6, "deadline_exceeded"]] as const) {
      const error = nativeError("stopped", { code, details: details(VelrErrorCategory.SyntaxError) });
      expect(error).not.toBeInstanceOf(VelrQueryError);
      expect(error.stopReason).toBe(reason);
      expect(error.retryable).toBe(false);
    }
  });

  it("preserves reports, explanation fallback, and original causes", () => {
    const cause = new TypeError("original cause");
    const error = nativeError("Complete diagnostic\nwith source guidance", {
      code: -4, details: details(VelrErrorCategory.ConstraintVerificationFailed), cause,
    });
    expect(error.report).toBe(error.message);
    expect(error.report).toBe("Complete diagnostic\nwith source guidance");
    expect(error.explanation).toBe("Short explanation.");
    expect(error.cause).toBe(cause);
    expect(error.position).toEqual({ line: 2, column: 8 });
    for (const local of [new VelrError("local"), new VelrQueryError("local"), new VelrStateError("local")]) {
      expect(local.report).toBe("local");
      expect(local.explanation).toBe("local");
    }
  });

  it("keeps old and unknown schemas unclassified without reading diagnostic prose", () => {
    const report = "SyntaxError at compile time: UnknownFunction";
    const legacy = nativeError(report, { code: -4 });
    expect(legacy).not.toBeInstanceOf(VelrQueryError);
    expect(legacy.category).toBeNull();
    expect(legacy.report).toBe(report);
    expect(legacy.explanation).toBe(report);
    const future = { ...details(VelrErrorCategory.SyntaxError)!, version: 2 };
    const incompatible = nativeError(report, { details: future as never });
    expect(incompatible).not.toBeInstanceOf(VelrQueryError);
    expect(incompatible.details).toBeUndefined();
  });
});
