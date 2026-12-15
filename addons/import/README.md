# Velr CSV Importer for JavaScript and TypeScript

Use the importer to bulk load CSV files into a new Velr database. The importer
runs locally and includes a native runtime for your platform. Node.js 22 or
newer is required. This package uses ES modules. From CommonJS, load it with
`import("@velr-ai/velr-import")`.

```sh
npm install @velr-ai/velr-import@0.2.71
```

```js
import { importCsv } from "@velr-ai/velr-import";

const report = importCsv("people.velr", {
  files: ["people.csv", "knows.csv"],
  badTolerance: 0
});
console.log(report.destination, report.nodes, report.relationships);
```

Use `files` for one or more files with embedded graph CSV headers. For example,
a node file can start with `id:ID(Person),name:string,:LABEL`, and a relationship
file with `:START_ID(Person),:END_ID(Person),:TYPE`. Inputs can be plain UTF-8
CSV, gzip, or an unencrypted ZIP containing a single CSV. Set `manifest` in
place of `files` to use a version 1 TOML manifest for grouped parts and separate
headers. Paths in the options are relative to the working directory. Paths
in a manifest are relative to that manifest.
[CSV headers and TOML manifest format](https://docs.rs/velr-import/latest/velr_import/#csv-files-and-headers)

File inputs use header detection for the field delimiter by default. To import
semicolon-separated CSV, pass `delimiter: ";"` and choose a different separator
for arrays and labels, such as `arrayDelimiter: "|"`. The default array and
label separator is a semicolon. In a manifest, set `array_delimiter` to choose
that separator. The JavaScript options override the manifest settings.

Omitted trailing fields are treated as empty fields. For example, an omitted
trailing `:LABEL` adds no labels from that column. `badTolerance: 0` rejects
skipped entries.

`importCsv` is synchronous and returns the absolute destination path, counts,
elapsed time and any post-publication warnings. Report integers outside
JavaScript's safe integer range use `bigint`. Install `@velr-ai/velr` to query
the published file. For an existing destination, close all connections before
using `overwrite: true`. A failed import before publication preserves the
existing file. Set `reportFile` to retain diagnostics on disk when needed.
