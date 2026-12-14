import assert from "node:assert/strict";
import { test } from "node:test";
import { Velr, VelrError } from "@velr-ai/velr";
import { apply, plan, validate, VelrOntologyError } from "@velr-ai/velr-ontology";

const assets = `
schema: https://neo4j.com/docs/ontology-graph-spec/3.0.0/schema.json
id: assets
version: '1'
extensions:
  custom:
    exact: 9007199254740993
nodes:
  component:
    labels:
      identifier: Component
      implied: [Asset]
    properties:
      code: {type: STRING, key: true}
  site:
    label: Site
relationships:
  installed:
    type: INSTALLED_AT
    from: {node: component}
    to: {node: site}
`;

test("validate and plan ontology text independently of a catalog", () => {
  const report = validate(assets);
  assert.deepEqual(report.diagnostics, []);
  assert.equal(report.model.id, "assets");
  assert.equal(report.model.extensions.custom.exact, 9007199254740993n);
  const invalid = validate('{"id":"assets"}');
  assert.equal(invalid.model, null);
  assert.equal(invalid.diagnostics[0].code, "missing_schema");

  const offline = plan(assets);
  assert.equal(offline.snapshot, null);
  assert.equal(offline.statements.length, 1);
  assert.deepEqual(offline.diagnostics, []);
  const structure = plan(assets, { enforceStructure: true });
  assert.match(structure.statements[0], /^ALTER CURRENT GRAPH TYPE ADD/);
  assert.deepEqual(structure.diagnostics, []);
});

test("plan against the catalog and apply the reviewed ontology atomically", () => {
  const db = Velr.open(null);
  try {
    const preview = plan(assets, { db, enforceStructure: true });
    assert.deepEqual(preview.diagnostics, []);
    assert.deepEqual(plan(assets, { snapshot: preview.snapshot, enforceStructure: true }), preview);
    assert.throws(() => plan(assets, { db, snapshot: preview.snapshot }), /either db or snapshot/);
    const reviewed = JSON.parse(JSON.stringify(preview));
    const applyReport = apply(db, reviewed);
    assert.equal(applyReport.applied, reviewed.statements.length);
    assert.ok(applyReport.applied > 0);
    db.run("CREATE (c:Component:Asset {code:'A'}), (s:Site) CREATE (c)-[:INSTALLED_AT]->(s)");
    assert.throws(() => db.run("CREATE (:Component:Asset {code:'A'})"), VelrError);
    assert.throws(() => db.run("CREATE (:Component {code:'B'})"), VelrError);
    assert.throws(() => db.run("MATCH (c:Component) CREATE (c)-[:INSTALLED_AT]->(:Warehouse)"), VelrError);
    assert.deepEqual(apply(db, plan(assets, { db, enforceStructure: true })), { applied: 0 });
  } finally {
    db.close();
  }
});

test("reject edited and stale plans, then roll back an earlier constraint and its index", () => {
  const db = Velr.open(null);
  try {
    const original = plan(assets, { db });
    const edited = { ...original, statements: ["CREATE (:Injected)", ...original.statements] };
    assert.throws(() => apply(db, edited), (error) => error instanceof VelrOntologyError && error.code === "plan_changed");
    db.run("CREATE RANGE INDEX another FOR (n:Other) ON (n.code)");
    assert.throws(() => apply(db, original), (error) => error instanceof VelrOntologyError && error.code === "stale_plan");
    assert.deepEqual(db.query("MATCH (n:Injected) RETURN n"), []);

    const source = `
schema: https://neo4j.com/docs/ontology-graph-spec/3.0.0/schema.json
id: rollback
version: '1'
nodes:
  device:
    label: Device
    properties:
      alpha: {unique: true}
      beta: {must_exist: true}
`;
    db.run("CREATE (:Device {alpha:'ok'})");
    const indexes = "SHOW INDEXES YIELD name RETURN name ORDER BY name";
    const before = db.query(indexes);
    const preview = plan(source, { db });
    assert.match(preview.statements[0], /IS UNIQUE/);
    assert.throws(() => apply(db, preview), VelrError);
    assert.deepEqual(db.query("SHOW CONSTRAINTS YIELD name"), []);
    assert.deepEqual(db.query(indexes), before);
    db.run("CREATE (:Device {alpha:'ok'})");
  } finally {
    db.close();
  }
});
