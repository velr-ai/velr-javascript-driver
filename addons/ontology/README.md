# Velr Ontology for JavaScript and TypeScript

Velr Ontology validates and plans schema constraints described in YAML or JSON
using the [Ontology Graph Spec](https://neo4j.com/docs/ontology-graph-spec/format/getting-started/).
It supports format versions 1.0.0, 1.1.0, 1.2.0, 2.0.0, and 3.0.0. Node.js 22
or newer is required.

```sh
npm install @velr-ai/velr-ontology@0.2.71
```

This package uses ES modules. In CommonJS, load it from an async function with
`await import("@velr-ai/velr-ontology")`.

```js
import { readFileSync } from "node:fs";
import { plan, validate } from "@velr-ai/velr-ontology";

const source = readFileSync("model.yaml", "utf8");
const validation = validate(source);
if (validation.diagnostics.length) {
  console.log(validation.diagnostics);
} else {
  const preview = plan(source);
  console.log(preview.statements, preview.diagnostics, preview.notes);
}
```

Use the synchronous `@velr-ai/velr` driver to plan against an existing catalog
and apply a reviewed plan. Install the matching driver release and pass a
writable connection to `apply`.

```js
import { readFileSync } from "node:fs";
import { Velr } from "@velr-ai/velr";
import { apply, plan } from "@velr-ai/velr-ontology";

const source = readFileSync("model.yaml", "utf8");
const db = Velr.open("people.velr");
try {
  const reviewed = plan(source, { db });
  if (reviewed.diagnostics.length) throw new Error(JSON.stringify(reviewed.diagnostics));
  console.log(reviewed.statements);
  console.log(apply(db, reviewed).applied);
} finally {
  db.close();
}
```

`validate` reports format and model diagnostics. Integers outside JavaScript's
safe integer range appear as `bigint` in the validated model. `plan` reports the constraints
Velr can enforce, along with notes and blocking diagnostics. Set
`enforceStructure: true` to include rules for implied labels and relationship
endpoints. Preserve the entire plan when saving it for review. `apply` checks
the live catalog again and commits all statements in one transaction. If a
plan is stale or a constraint rejects existing data, the transaction rolls back.
Only planning against a database and applying a plan inspect its catalog.
