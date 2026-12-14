import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const checker = fileURLToPath(new URL("check-public-release.mjs", import.meta.url));
const version = "0.2.71";
const sourceCommit = "2".repeat(40);
const platforms = [
  ["darwin-arm64", "darwin", "arm64"],
  ["darwin-x64", "darwin", "x64"],
  ["linux-arm64-gnu", "linux", "arm64"],
  ["linux-x64-gnu", "linux", "x64"],
  ["win32-x64-msvc", "win32", "x64"],
];

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "velr-npm-inventory-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const writeJson = (relative, value) => {
    const file = join(root, relative);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(value));
  };
  const manifest = (packages) => writeJson(".velr-npm-release.json", { version, sourceCommit, packages });
  const check = (...args) => spawnSync(process.execPath, [checker, ...args], { cwd: root, encoding: "utf8" });
  const createGroup = (group) => {
    const core = group === "core";
    const name = core ? "@velr-ai/velr" : `@velr-ai/velr-${group}`;
    const directory = core ? "." : `addons/${group}`;
    const optionalDependencies = {};
    const packages = platforms.map(([platform, os, cpu]) => {
      const runtime = `${core ? "@velr-ai/runtime" : name}-${platform}`;
      const relative = `${directory === "." ? "" : `${directory}/`}runtime/${platform}`;
      const libc = os === "linux" ? ["glibc"] : undefined;
      writeJson(`${relative}/package.json`, { name: runtime, version, os: [os], cpu: [cpu], libc });
      optionalDependencies[runtime] = version;
      return { name: runtime, directory: relative };
    });
    writeJson(`${directory}/package.json`, { name, version, optionalDependencies });
    return [...packages, { name, directory }];
  };
  return { manifest, check, createGroup };
}

test("the public tag preserves the version and identifies the selected groups", (t) => {
  const { manifest, check, createGroup } = fixture(t);
  const core = createGroup("core");
  const gds = createGroup("gds");
  const ontology = createGroup("ontology");

  manifest(core);
  assert.equal(check("--print-tag").stdout.trim(), "v0.2.71");

  manifest([...gds, ...ontology]);
  assert.equal(check("--print-tag").stdout.trim(), "v0.2.71-npm-gds-ontology");
  const result = check("--public-tag", "v0.2.71-npm-gds-ontology", "--source-commit", sourceCommit);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim().split("\n").length, 12);
  assert.match(result.stdout, /^@velr-ai\/velr-gds\t0\.2\.71\taddons\/gds$/m);
  assert.doesNotMatch(result.stdout, /^@velr-ai\/velr\t/m);
  assert.match(check("--public-tag", "v0.2.71").stderr, /Expected public tag v0.2.71-npm-gds-ontology/);
});

test("a selection must contain all its runtimes before its facade", (t) => {
  const { manifest, check, createGroup } = fixture(t);
  const packages = createGroup("import");
  manifest(packages.slice(0, -1));
  assert.match(check().stderr, /must select complete package groups/);
  manifest([packages.at(-1), ...packages.slice(0, -1)]);
  assert.match(check().stderr, /be listed after its runtimes/);
});

test("release inventories cannot identify arbitrary paths or duplicate packages", (t) => {
  const { manifest, check, createGroup } = fixture(t);
  const packages = createGroup("core");
  manifest([{ ...packages[0], directory: "../private" }, ...packages.slice(1)]);
  assert.match(check().stderr, /Unexpected or duplicate npm release package/);
  manifest([...packages, packages[0]]);
  assert.match(check().stderr, /Unexpected or duplicate npm release package/);
});
