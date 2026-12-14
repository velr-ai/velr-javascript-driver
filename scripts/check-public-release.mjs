#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

const { values } = parseArgs({ options: {
  version: { type: "string" },
  "source-commit": { type: "string" },
  "public-tag": { type: "string" },
  "print-tag": { type: "boolean" },
  "check-packed": { type: "boolean" },
} });

const readJson = (filename) => JSON.parse(readFileSync(filename, "utf8"));
const inventory = readJson(".velr-npm-release.json");
const { version, sourceCommit, packages } = inventory;

if (typeof version !== "string" || !/^\d+\.\d+\.\d+$/.test(version) ||
    (values.version && version !== values.version)) {
  throw new Error("The npm release manifest must match the requested version");
}
if (typeof sourceCommit !== "string" || !/^[a-f0-9]{40}$/.test(sourceCommit) ||
    (values["source-commit"] && sourceCommit !== values["source-commit"])) {
  throw new Error("The npm release manifest must match the pinned source commit");
}

const platforms = new Map([
  ["darwin-arm64", ["darwin", "arm64"]],
  ["darwin-x64", ["darwin", "x64"]],
  ["linux-arm64-gnu", ["linux", "arm64", "glibc"]],
  ["linux-x64-gnu", ["linux", "x64", "glibc"]],
  ["win32-x64-msvc", ["win32", "x64"]],
]);
const packageGroups = new Map([
  ["core", ["@velr-ai/velr", ".", "@velr-ai/runtime", "velrc"]],
  ["gds", ["@velr-ai/velr-gds", "addons/gds", "@velr-ai/velr-gds", "velr_gds"]],
  ["import", ["@velr-ai/velr-import", "addons/import", "@velr-ai/velr-import", "velr_import_native"]],
  ["ontology", ["@velr-ai/velr-ontology", "addons/ontology", "@velr-ai/velr-ontology", "velr_ontology"]],
]);
const packageDefinitions = new Map();
for (const [group, [facade, directory, runtime, stem]] of packageGroups) {
  const expectedRuntimes = {};
  for (const [platform, [os, cpu, libc]] of platforms) {
    const name = `${runtime}-${platform}`;
    const library = os === "win32" ? `${stem}.dll` : `lib${stem}.${os === "darwin" ? "dylib" : "so"}`;
    packageDefinitions.set(name, {
      group,
      directory: directory === "." ? `runtime/${platform}` : `${directory}/runtime/${platform}`,
      os,
      cpu,
      libc,
      payload: `prebuilt/${library}`,
    });
    expectedRuntimes[name] = version;
  }
  packageDefinitions.set(facade, { group, directory, expectedRuntimes });
}

if (!Array.isArray(packages) || packages.length === 0) {
  throw new Error("The npm release manifest must list at least one package");
}
const seen = new Set();
const targets = new Set();
for (const { name, directory } of packages) {
  const definition = packageDefinitions.get(name);
  if (!definition || directory !== definition.directory || seen.has(name)) {
    throw new Error(`Unexpected or duplicate npm release package: ${name} (${directory})`);
  }
  const pkg = readJson(join(directory, "package.json"));
  if (pkg.name !== name || pkg.version !== version) {
    throw new Error(`${directory}/package.json must name ${name}@${version}`);
  }
  if (definition.payload) {
    if (JSON.stringify(pkg.os) !== JSON.stringify([definition.os]) ||
        JSON.stringify(pkg.cpu) !== JSON.stringify([definition.cpu]) ||
        JSON.stringify(pkg.libc) !== JSON.stringify(definition.libc ? [definition.libc] : undefined)) {
      throw new Error(`${name} has the wrong npm platform selectors`);
    }
  } else {
    const runtimeEntries = Object.entries(definition.expectedRuntimes);
    if (runtimeEntries.some(([runtime, pin]) => !seen.has(runtime) || pkg.optionalDependencies?.[runtime] !== pin) ||
        Object.keys(pkg.optionalDependencies ?? {}).length !== runtimeEntries.length) {
      throw new Error(`${name} must pin every runtime to ${version} and be listed after its runtimes`);
    }
    targets.add(definition.group);
  }
  seen.add(name);
}
if (seen.size !== targets.size * (platforms.size + 1)) {
  throw new Error("The npm release manifest must select complete package groups");
}

const selected = [...packageGroups.keys()].filter((group) => targets.has(group));
const tag = selected.length === 1 && selected[0] === "core"
  ? `v${version}` : `v${version}-npm-${selected.join("-")}`;
if (values["public-tag"] && values["public-tag"] !== tag) {
  throw new Error(`Expected public tag ${tag} for the npm release manifest`);
}

function stagedFiles(directory, relative = "") {
  return readdirSync(resolve(directory, relative), { withFileTypes: true }).flatMap((entry) => {
    const path = relative ? `${relative}/${entry.name}` : entry.name;
    if (entry.name === ".git" || entry.name === "node_modules" || entry.name === ".npm-cache") return [];
    if (entry.isSymbolicLink()) throw new Error(`Unexpected symbolic link: ${path}`);
    return entry.isDirectory() ? stagedFiles(directory, path) : [path];
  });
}

function rejectPrivateFiles(files) {
  const privateFiles = files.filter((path) => /(?:^|\/)(?:Cargo\.(?:toml|lock)|build\.rs)$|\.(?:rs|rlib|rmeta|a|pdb)$/.test(path));
  if (privateFiles.length) throw new Error(`Private build files in npm release: ${privateFiles.join(", ")}`);
}

function packedFiles(directory, name) {
  const pack = spawnSync("npm", ["pack", "--dry-run", "--json"], { cwd: directory, encoding: "utf8" });
  if (pack.status !== 0) throw new Error(`npm pack dry run failed for ${name}: ${pack.stderr || pack.error}`);
  const report = JSON.parse(pack.stdout);
  const result = Array.isArray(report) && report.length === 1 ? report[0] : report[name];
  if (result?.name !== name || result.version !== version || !result.files?.length) {
    throw new Error(`Expected a package file report for ${name}@${version}`);
  }
  return result.files.map((file) => file.path);
}

function exportedFiles(entry) {
  if (typeof entry === "string") return [entry.replace(/^\.\//, "")];
  if (!entry || typeof entry !== "object") return [];
  return Object.values(entry).flatMap(exportedFiles);
}

if (values["check-packed"]) {
  rejectPrivateFiles(stagedFiles("."));
  for (const { name, directory } of packages) {
    const definition = packageDefinitions.get(name);
    const files = packedFiles(directory, name);
    rejectPrivateFiles(files);
    if (definition.payload) {
      const required = ["package.json", "README.md", "LICENSE.runtime", definition.payload];
      if (definition.group === "ontology") required.push("LICENSE-APACHE-2.0", "NOTICE.schemas");
      const allowedFiles = new Set([...required, "LICENSE", "LICENSE.native"]);
      if (required.some((file) => !files.includes(file)) || files.some((file) => !allowedFiles.has(file))) {
        throw new Error(`Unexpected native package contents for ${name}: ${files.join(", ")}`);
      }
    } else {
      const pkg = readJson(join(directory, "package.json"));
      const entries = exportedFiles([pkg.main, pkg.module, pkg.types, pkg.exports]);
      const required = ["README.md", "LICENSE", ...entries];
      if (required.some((file) => !files.includes(file)) ||
          files.some((file) => /^(?:addons|runtime|rust|prebuilt)\//.test(file))) {
        throw new Error(`Unexpected packed files for the ${name} facade: ${files.join(", ")}`);
      }
    }
  }
}

if (values["print-tag"]) {
  console.log(tag);
} else {
  for (const { name, directory } of packages) console.log(`${name}\t${version}\t${directory}`);
}
