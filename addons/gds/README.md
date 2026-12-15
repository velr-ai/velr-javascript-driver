# Velr Graph Data Science for JavaScript and TypeScript

`@velr-ai/velr-gds` adds graph projections and analytics to connections opened
with the Velr driver. Install matching releases of the driver and add-on.

```sh
npm install @velr-ai/velr@0.2.71 @velr-ai/velr-gds@0.2.71
```

This package uses ES modules. In CommonJS, load it from an async function with
`await import("@velr-ai/velr-gds")`.

```js
import { Velr } from "@velr-ai/velr";
import { Gds } from "@velr-ai/velr-gds";

const db = Velr.open(null, { extensions: [new Gds()] });
try {
  db.run("CREATE (:Station {name: 'Central'})-[:ROUTE]->(:Station {name: 'West'})");
  db.run("CALL gds.graph.project('routes', 'Station', 'ROUTE')");
  console.log(db.query("CALL gds.pageRank.stream('routes') YIELD nodeId, score RETURN nodeId, score"));
} finally {
  db.close();
}
```

Pass the same `extensions` option to `Velr.openReadonly()` or to the async
worker's `open()` and `openReadonly()` methods. Each connection owns its named
projections. Read-only connections can run analytics, while write-back
procedures require a writable database. The default GDS memory budget is
512 MiB per connection. Set `new Gds({ memoryLimitBytes: 64 * 1024 * 1024 })` to
set a smaller budget.

npm installs the matching native library on supported macOS, Linux glibc,
and Windows platforms. `VELR_GDS_LIBRARY` can select an explicit matching
library for development. Load only native libraries you trust.
