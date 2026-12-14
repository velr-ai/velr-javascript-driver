import { loadAddon } from "./native.mjs";

const run = loadAddon("ontology", {
  darwin: "libvelr_ontology.dylib",
  linux: "libvelr_ontology.so",
  win32: "velr_ontology.dll"
});

export class VelrOntologyError extends Error {
  constructor(code, message, options) {
    super(message, options);
    this.name = "VelrOntologyError";
    this.code = code;
  }
}

function nativeRequest(command, fields) {
  let response;
  try {
    response = run({ command, ...fields });
  } catch (cause) {
    throw new VelrOntologyError("library_error", cause.message, { cause });
  }
  if (response?.ok === false && typeof response.error?.code === "string" && typeof response.error.message === "string") {
    throw new VelrOntologyError(response.error.code, response.error.message);
  }
  if (response?.ok !== true || !response.report || typeof response.report !== "object" || Array.isArray(response.report)) {
    throw new VelrOntologyError("invalid_response", "Native ontology library returned an invalid report.");
  }
  return response.report;
}

function validateSource(source) {
  if (typeof source !== "string" || !source.isWellFormed()) {
    throw new TypeError("source must be ontology document text containing valid Unicode.");
  }
}

export function validate(source) {
  validateSource(source);
  return nativeRequest("validate", { source });
}

function readCatalogRows(db, query) {
  if (typeof query !== "string" || !query) {
    throw new VelrOntologyError("invalid_response", "Native ontology library returned an invalid catalog query.");
  }
  const table = db.execOne(query);
  try {
    return table.collect((row) => row.map((cell) => cell.asJs()));
  } finally {
    table.close();
  }
}

function readSnapshot(db) {
  const { constraints, indexes } = nativeRequest("snapshot_queries");
  return JSON.stringify({
    constraints: readCatalogRows(db, constraints),
    indexes: readCatalogRows(db, indexes)
  });
}

export function plan(source, { db, snapshot, enforceStructure = false } = {}) {
  validateSource(source);
  if (snapshot !== undefined && typeof snapshot !== "string") throw new TypeError("snapshot must be JSON text.");
  if (typeof enforceStructure !== "boolean") throw new TypeError("enforceStructure must be a boolean.");
  if (db !== undefined) {
    if (snapshot !== undefined) throw new TypeError("Supply either db or snapshot.");
    snapshot = readSnapshot(db);
  }
  return nativeRequest("plan", { source, snapshot, enforce_structure: enforceStructure });
}

export function apply(db, reviewedPlan) {
  if (!db || typeof db.transaction !== "function") throw new TypeError("apply requires a writable Velr connection.");
  if (!reviewedPlan || typeof reviewedPlan !== "object" || Array.isArray(reviewedPlan)) {
    throw new TypeError("apply requires a reviewed ontology plan.");
  }
  return db.transaction((tx) => {
    const { statements } = nativeRequest("prepare_apply", { plan: reviewedPlan, snapshot: readSnapshot(tx) });
    if (!Array.isArray(statements) || statements.some((statement) => typeof statement !== "string")) {
      throw new VelrOntologyError("invalid_response", "Native ontology library returned invalid schema statements.");
    }
    for (const statement of statements) tx.run(statement);
    return { applied: statements.length };
  });
}
