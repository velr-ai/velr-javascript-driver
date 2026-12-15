import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import ts from "typescript";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const readText = (path) => readFileSync(path, "utf8").replace(/\r\n?/g, "\n");
const sources = ["src/driver.ts", "src/errors.ts", "src/error-identifiers.ts", "src/types.ts", "src/worker/index.ts"];
const exported = (node) => node.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
const hidden = (node) => node.modifiers?.some((m) => [ts.SyntaxKind.PrivateKeyword, ts.SyntaxKind.ProtectedKeyword].includes(m.kind))
  || (node.name && ts.isPrivateIdentifier(node.name))
  || node.jsDoc?.some((doc) => doc.tags?.some((tag) => tag.tagName.text === "internal"));
const documentation = (node) => (node.jsDoc ?? []).map((doc) => ts.getTextOfJSDocComment(doc.comment) ?? "").filter(Boolean).join("\n\n");
const unwrapExpression = (node) => {
  while (ts.isAsExpression(node) || ts.isParenthesizedExpression(node) || ts.isSatisfiesExpression(node) || ts.isTypeAssertionExpression(node)) node = node.expression;
  return node;
};
const constantObject = (initializer, source) => {
  if (!initializer) return undefined;
  let node = unwrapExpression(initializer);
  if (ts.isCallExpression(node) && node.expression.getText(source) === "Object.freeze" && node.arguments.length === 1) {
    node = unwrapExpression(node.arguments[0]);
  }
  return ts.isObjectLiteralExpression(node) ? node : undefined;
};
let output = `# JavaScript and TypeScript API reference

The root module exports the synchronous API; import \`@velr-ai/velr/worker\`
for the async worker API. This reference is generated from the same API comments
included in the published type declarations and editor help.

Start with the [README](README.md), see [task guides](GUIDE.md) for workflows, and
use the [query language reference](QUERY_LANGUAGE.md) for Cypher.

All result handles require their parents to remain open. Close cursors, tables,
streams, traces, and transactions when finished; connection close invalidates its
children. Close is idempotent. Database operations can fail both at query start
and during result reads. Direct operations throw \`VelrError\` for runtime failures;
\`VelrQueryError\` groups classified Cypher failures, and \`VelrStateError\`
identifies closed handles. Invalid arguments/conversions use \`VelrTypeError\`.
\`error.report\` retains the original \`message\`; \`error.explanation\` returns
the concise runtime explanation when available, otherwise that original message.
Compare \`category\` and \`detail\` against the frozen \`VelrErrorCategory\` and
\`VelrErrorDetail\` constants. Their corresponding TypeScript types also accept
future string identifiers. Older runtimes may omit metadata and return a base
\`VelrError\` without a query classification. Worker operations reject promises
with the same public error families; await both operations and cleanup. A worker child
invalidated through a parent can reject with \`VelrStateError\`; its
\`closed\` flag records closure of that individual handle and can remain false
after parent closure. Keep parents open until their children are finished.
In-memory databases
cannot create fulltext or vector indexes. Use a file path for those features.

Direct transaction and savepoint helpers reject async callbacks and returned
thenables with \`VelrTypeError\`. Direct row visitors and mappers run
synchronously. Worker counterparts await supported callbacks. Explicit
transaction cancellation may end the transaction. Start a new one after it ends.
Generic result types assert the caller's expected shape and do not validate
returned data.

`;
// Backticks in the prologue are escaped above to keep this source readable.
output = output.replaceAll("\`", "`");
const missing = [];
let documented = 0;
for (const file of sources) {
  const source = ts.createSourceFile(file, readText(resolve(root, file)), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const classes = new Map(source.statements.filter(ts.isClassDeclaration).map((n) => [n.name?.text, n]));
  const constants = new Set(source.statements.filter(ts.isVariableStatement).filter(exported)
    .flatMap((statement) => statement.declarationList.declarations.filter((declaration) => ts.isIdentifier(declaration.name)).map((declaration) => declaration.name.text)));
  for (const node of source.statements) {
    if (!exported(node) || hidden(node)) continue;
    if (ts.isVariableStatement(node)) {
      if (!(node.declarationList.flags & ts.NodeFlags.Const)) throw new Error(`${file}: exported values must use const declarations`);
      for (const declaration of node.declarationList.declarations) {
        if (!ts.isIdentifier(declaration.name)) throw new Error(`${file}: exported constant destructuring requires an explicit API declaration`);
        const name = declaration.name.text;
        const comment = documentation(declaration) || documentation(node);
        if (!comment) missing.push(name);
        const object = constantObject(declaration.initializer, source);
        if (!object) throw new Error(`${file}: exported constant ${name} requires a documented object literal`);
        const properties = object.properties.map((property) => {
          if (!ts.isPropertyAssignment(property)) throw new Error(`${file}: ${name} must declare each constant property explicitly`);
          const propertyName = property.name.getText(source);
          const value = unwrapExpression(property.initializer);
          if (!(ts.isStringLiteral(value) || ts.isNumericLiteral(value) || value.kind === ts.SyntaxKind.TrueKeyword || value.kind === ts.SyntaxKind.FalseKeyword)) {
            throw new Error(`${file}: ${name}.${propertyName} must have a literal identifier value`);
          }
          const docs = documentation(property);
          if (!docs) missing.push(`${name}.${propertyName}`);
          return { name: propertyName, docs, signature: `readonly ${propertyName}: ${value.getText(source)};` };
        });
        output += `## ${name}\n\n${comment}\n\n\`\`\`ts\nexport declare const ${name}: Readonly<{\n${properties.map((property) => `  ${property.signature}`).join("\n")}\n}>;\n\`\`\`\n\n`;
        for (const property of properties) {
          output += `### ${name}.${property.name}\n\n${property.docs}\n\n\`\`\`ts\n${property.signature}\n\`\`\`\n\n`;
          documented++;
        }
        documented++;
      }
      continue;
    }
    if (!ts.isClassDeclaration(node) && !ts.isInterfaceDeclaration(node) && !ts.isTypeAliasDeclaration(node)) continue;
    const name = node.name.text;
    const comment = documentation(node);
    if (!comment) missing.push(name);
    const heading = ts.isTypeAliasDeclaration(node) && constants.has(name) ? `${name} (type)` : name;
    output += `## ${heading}\n\n${comment}\n\n`;
    if (!ts.isClassDeclaration(node)) {
      output += `\`\`\`ts\n${node.getText(source)}\n\`\`\`\n\n`;
      if (ts.isInterfaceDeclaration(node)) {
        for (const member of node.members) {
          if (!documentation(member)) missing.push(`${name}.${member.name?.getText(source)}`);
          documented++;
        }
      }
      documented++;
      continue;
    }
    const baseName = node.heritageClauses?.find((h) => h.token === ts.SyntaxKind.ExtendsKeyword)?.types[0]?.expression.getText(source);
    const inherited = classes.get(baseName)?.members ?? [];
    const names = new Set(node.members.map((n) => n.name?.getText(source)));
    const members = [...node.members, ...inherited.filter((n) => !names.has(n.name?.getText(source)) && !ts.isConstructorDeclaration(n))];
    for (const member of members) {
      if (hidden(member) || !member.name && !ts.isConstructorDeclaration(member)) continue;
      const memberName = member.name?.getText(source) ?? "constructor";
      const docs = documentation(member);
      if (!docs) missing.push(`${name}.${memberName}`);
      const signature = member.body ? member.getText(source).slice(0, member.body.pos - member.getStart(source)).trim() : member.getText(source).trim();
      output += `### ${name}.${memberName}\n\n${docs}\n\n\`\`\`ts\n${signature}\n\`\`\`\n\n`;
      documented++;
    }
  }
}
if (missing.length) throw new Error(`Missing public API comments: ${missing.join(", ")}`);
output = output.trimEnd() + "\n";
const outputPath = resolve(root, "API.md");
if (process.argv.includes("--check")) {
  if (readText(outputPath) !== output) throw new Error("API.md is stale; run npm run docs:api");
} else {
  writeFileSync(outputPath, output);
}
console.log(`Verified ${documented} public API declarations and fields; internal members are excluded.`);
