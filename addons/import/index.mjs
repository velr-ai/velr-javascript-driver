import { loadAddon } from "./native.mjs";

const run = loadAddon("import", {
  darwin: "libvelr_import_native.dylib",
  linux: "libvelr_import_native.so",
  win32: "velr_import_native.dll"
});

export class VelrImportError extends Error {
  constructor(message, options) {
    super(message, options);
    this.name = "VelrImportError";
  }
}

function pathArgument(path, name) {
  if (typeof path !== "string" || !path || path.includes("\0") || !path.isWellFormed()) {
    throw new TypeError(`${name} must be a nonempty path string containing valid Unicode and no NUL bytes.`);
  }
  return path;
}

function integerOption(value, name) {
  if (value !== undefined && (!Number.isSafeInteger(value) || value < 0)) {
    throw new TypeError(`${name} must be a nonnegative safe integer.`);
  }
  return value;
}

function delimiterOption(value, name) {
  if (value !== undefined && (typeof value !== "string" || !value.isWellFormed() ||
      value === "\0" || [...value].length !== 1)) {
    throw new TypeError(`${name} must be a single Unicode character other than NUL.`);
  }
  return value;
}

function booleanOption(value, name) {
  if (value !== undefined && typeof value !== "boolean") throw new TypeError(`${name} must be a boolean.`);
  return value;
}

export function importCsv(destination, options) {
  pathArgument(destination, "destination");
  const { files, manifest, delimiter, arrayDelimiter, memoryBytes, readBufferBytes, badTolerance,
    skipDuplicateNodes, skipBadRelationships, reportFile, overwrite = false } = options ?? {};
  if ((files === undefined) === (manifest === undefined)) {
    throw new TypeError("Supply exactly one of files or manifest.");
  }
  let source;
  if (files !== undefined) {
    if (!Array.isArray(files) || files.length === 0) throw new TypeError("files must contain at least one path.");
    source = { kind: "files", files: Array.from(files, (file) => pathArgument(file, "CSV source")) };
  } else {
    source = { kind: "manifest", manifest: pathArgument(manifest, "manifest") };
  }
  const request = {
    command: "csv",
    destination,
    source,
    options: {
      delimiter: delimiterOption(delimiter, "delimiter"),
      array_delimiter: delimiterOption(arrayDelimiter, "arrayDelimiter"),
      memory_bytes: integerOption(memoryBytes, "memoryBytes"),
      read_buffer_bytes: integerOption(readBufferBytes, "readBufferBytes"),
      bad_tolerance: integerOption(badTolerance, "badTolerance"),
      skip_duplicate_nodes: booleanOption(skipDuplicateNodes, "skipDuplicateNodes"),
      skip_bad_relationships: booleanOption(skipBadRelationships, "skipBadRelationships"),
      report_file: reportFile === undefined ? undefined : pathArgument(reportFile, "reportFile"),
      overwrite: booleanOption(overwrite, "overwrite")
    }
  };

  let result;
  try {
    result = run(request);
  } catch (cause) {
    throw new VelrImportError(cause.message, { cause });
  }
  if (result?.status === "error" && typeof result.message === "string") throw new VelrImportError(result.message);
  const report = result?.report;
  if (result?.status !== "ok" || !report || typeof report.destination !== "string") {
    throw new VelrImportError("Native importer returned an invalid report.");
  }
  return {
    destination: report.destination,
    nodes: report.nodes,
    relationships: report.relationships,
    properties: report.properties,
    skipped: report.skipped,
    skippedNodes: report.skipped_nodes,
    skippedRelationships: report.skipped_relationships,
    elapsedMillis: report.elapsed_millis,
    warnings: report.warnings
  };
}
