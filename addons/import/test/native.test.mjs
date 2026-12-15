import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { gzipSync } from "node:zlib";
import { Velr } from "@velr-ai/velr";
import { importCsv, VelrImportError } from "@velr-ai/velr-import";

function tempDirectory(t) {
  const path = realpathSync(mkdtempSync(join(tmpdir(), "velr-npm-import-")));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

test("import compressed nodes and relationships and read the published graph", (t) => {
  const root = tempDirectory(t);
  const people = join(root, "pëople.csv.gz");
  const knows = join(root, "knows.csv");
  const destination = join(root, "gráph.db");
  writeFileSync(people, gzipSync("id:ID(people),name:string,:LABEL\n1,Ada,Person\n2,Lin,Person\n"));
  writeFileSync(knows, ":START_ID(people),:END_ID(people),since:long,:TYPE\n1,2,2024,KNOWS\n");

  const report = importCsv(destination, { files: [people, knows] });
  assert.equal(report.destination, destination);
  assert.equal(report.nodes, 2);
  assert.equal(report.relationships, 1);
  assert.equal(report.skipped, 0);
  assert.deepEqual(report.warnings, []);
  const db = Velr.openReadonly(destination);
  try {
    assert.deepEqual(db.query("MATCH (a:Person)-[r:KNOWS]->(b:Person) RETURN a.name AS fromName, b.name AS toName, r.since AS since"), [
      { fromName: "Ada", toName: "Lin", since: 2024 }
    ]);
  } finally {
    db.close();
  }
});

test("import with manifest options and retain the destination after failed overwrite", (t) => {
  const root = tempDirectory(t);
  writeFileSync(join(root, "people.csv"), ":ID|name:string\n1|Ada\n1|Lin\n");
  const manifest = join(root, "import.toml");
  writeFileSync(manifest, `version = 1
skip_duplicate_nodes = true
[[nodes]]
labels = ["Person"]
files = ["people.csv"]
`);
  const destination = join(root, "graph.db");
  const reportFile = join(root, "report.log");
  const options = { manifest, delimiter: "|", reportFile };
  const report = importCsv(destination, options);
  assert.equal(report.nodes, 1);
  assert.equal(report.skippedNodes, 1);
  assert.match(readFileSync(reportFile, "utf8"), /Published/);
  const before = readFileSync(destination);
  assert.throws(() => importCsv(destination, { ...options, overwrite: true, skipDuplicateNodes: false }),
    (error) => error instanceof VelrImportError && /duplicate/i.test(error.message));
  assert.deepEqual(readFileSync(destination), before);
});

test("omitted trailing CSV fields behave like empty fields at zero bad tolerance", (t) => {
  const root = tempDirectory(t);
  const people = join(root, "people.csv");
  const destination = join(root, "graph.db");
  writeFileSync(people, "id:ID(people),age:long,:LABEL\n1,5,Person\n2,6\n3,7,\n");

  const report = importCsv(destination, { files: [people], badTolerance: 0 });
  assert.equal(report.nodes, 3);
  assert.equal(report.skipped, 0);
  const db = Velr.openReadonly(destination);
  try {
    assert.deepEqual(db.query("MATCH (n) RETURN n.id AS id, n.age AS age, labels(n) AS labels ORDER BY id"), [
      { id: "1", age: 5, labels: ["Person"] },
      { id: "2", age: 6, labels: [] },
      { id: "3", age: 7, labels: [] }
    ]);
  } finally {
    db.close();
  }
});

test("a semicolon field delimiter can use a separate array and label delimiter", (t) => {
  const root = tempDirectory(t);
  const people = join(root, "people.csv");
  const destination = join(root, "graph.db");
  writeFileSync(people, "id:ID(people);skills:string[];:LABEL\n1;Cypher|Rust;Person|Contributor\n");

  const report = importCsv(destination, { files: [people], delimiter: ";", arrayDelimiter: "|" });
  assert.equal(report.nodes, 1);
  const db = Velr.openReadonly(destination);
  try {
    const [row] = db.query("MATCH (n:Person:Contributor) RETURN n.skills AS skills");
    assert.deepEqual(row.skills, ["Cypher", "Rust"]);
  } finally {
    db.close();
  }
  assert.throws(() => importCsv(join(root, "conflict.db"), {
    files: [people], delimiter: ";", arrayDelimiter: ";"
  }), (error) => error instanceof VelrImportError && /must differ from quote and array delimiter/.test(error.message));

  const manifest = join(root, "import.toml");
  writeFileSync(manifest, `version = 1
delimiter = ";"
[[nodes]]
files = ["people.csv"]
`);
  assert.equal(importCsv(join(root, "manifest.db"), { manifest, arrayDelimiter: "|" }).nodes, 1);
});

test("reject conflicting sources and invalid scalar inputs", () => {
  assert.throws(() => importCsv("graph.db", { files: ["nodes.csv"], manifest: "import.toml" }), /exactly one/);
  assert.throws(() => importCsv("graph.db", { files: [] }), /at least one path/);
  assert.throws(() => importCsv("graph.db", { files: ["bad\0.csv"] }), /NUL/);
  assert.throws(() => importCsv("graph.db", { manifest: "import.toml", badTolerance: 0.1 }), /safe integer/);
  assert.throws(() => importCsv("graph.db", { files: ["nodes.csv"], arrayDelimiter: "||" }), /arrayDelimiter.*single Unicode/);
});
