import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const targets = [
  ["core", ".", "@velr-ai/velr", "prebuilt", "velrc"],
  ["gds", "addons/gds", "@velr-ai/velr-gds", "gds-native", "velr_gds"],
  ["importer", "addons/import", "@velr-ai/velr-import", "velr-import-native", "velr_import_native"],
  ["ontology", "addons/ontology", "@velr-ai/velr-ontology", "velr-ontology-native", "velr_ontology"]
];
const platforms = [
  ["macos-aarch64", "dylib"],
  ["macos-x86_64", "dylib"],
  ["linux-x86_64", "so"],
  ["linux-aarch64", "so"],
  ["windows-x86_64", "dll"]
];
const prepare = fileURLToPath(new URL("./prepare-public-release.mjs", import.meta.url));
const check = fileURLToPath(new URL("./check-public-release.mjs", import.meta.url));
const version = "1.2.3";
const sourceCommit = "a".repeat(40);

function fixture(t) {
  const workspace = mkdtempSync(join(tmpdir(), "velr-npm-release-"));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const root = join(workspace, "package");
  const runtimeRoot = join(workspace, "runtimes");
  const artifacts = join(workspace, "artifacts");
  const notices = join(workspace, "notices");
  mkdirSync(join(root, "addons"), { recursive: true });
  mkdirSync(notices);
  for (const file of ["README.md", "package.json", "LICENSE", "LICENSE.runtime"]) {
    copyFileSync(new URL("../" + file, import.meta.url), join(root, file));
  }
  for (const file of ["LICENSE-APACHE-2.0", "NOTICE.schemas"]) {
    writeFileSync(join(notices, file), file);
  }
  writeFileSync(join(root, "addons/native.mjs"), "export {};");
  for (const [, directory, name, artifact, library] of targets) {
    if (directory !== ".") {
      mkdirSync(join(root, directory));
      const pkg = { name, description: "Test add-on" };
      const install = ["npm install"];
      if (directory === "addons/gds") {
        pkg.peerDependencies = { "@velr-ai/velr": "0.0.0" };
        install.push("@velr-ai/velr");
      }
      writeFileSync(join(root, directory, "package.json"), JSON.stringify(pkg));
      writeFileSync(join(root, directory, "README.md"), install.concat(name).join(" ") + "\n");
    }
    for (const [platform, suffix] of platforms) {
      const prebuilt = directory === "."
        ? join(runtimeRoot, platform, "prebuilt")
        : join(artifacts, artifact + "-" + platform);
      mkdirSync(prebuilt, { recursive: true });
      const file = (suffix === "dll" ? "" : "lib") + library + "." + suffix;
      writeFileSync(join(prebuilt, file), name + " " + platform);
    }
  }
  return {
    root, artifacts, flags: [
      prepare, "--root", root, "--runtime-root", runtimeRoot, "--artifacts-root", artifacts,
      "--ontology-notices-root", notices, "--version", version, "--source-commit", sourceCommit,
      "--public-repo", "velr-ai/velr-javascript-driver"
    ]
  };
}

function run(fixture, selected) {
  const switches = targets.flatMap(([input]) => ["--include-" + input, String(selected.includes(input))]);
  return spawnSync(process.execPath, [...fixture.flags, ...switches], { encoding: "utf8" });
}

test("the npm release manifest contains only selected, complete platform families", (t) => {
  const staging = fixture(t);
  for (let mask = 1; mask < 16; mask += 1) {
    const selected = targets.filter((_, position) => mask & (1 << position));
    const result = run(staging, selected.map(([input]) => input));
    assert.equal(result.status, 0, result.stderr);
    const manifest = JSON.parse(readFileSync(join(staging.root, ".velr-npm-release.json")));
    assert.equal(manifest.version, version);
    assert.equal(manifest.sourceCommit, sourceCommit);
    assert.equal(manifest.packages.length, selected.length * 6);
    assert.deepEqual(manifest.packages.filter((_, position) => position % 6 === 5),
      selected.map(([, directory, name]) => ({ name, directory })));
    const selectedTag = execFileSync(process.execPath, [check, "--print-tag"], {
      cwd: staging.root, encoding: "utf8"
    }).trim();
    const names = selected.map(([input]) => input === "importer" ? "import" : input);
    assert.equal(selectedTag, names.join() === "core" ? "v" + version : "v" + version + "-npm-" + names.join("-"));
  }
  assert.equal(readFileSync(join(staging.root, "addons/ontology/runtime/darwin-arm64/NOTICE.schemas"), "utf8"),
    "NOTICE.schemas");
  assert.equal(readFileSync(join(staging.root, "addons/import/runtime/win32-x64-msvc/prebuilt/velr_import_native.dll"), "utf8"),
    "@velr-ai/velr-import windows-x86_64");
  const gds = JSON.parse(readFileSync(join(staging.root, "addons/gds/package.json")));
  assert.equal(gds.peerDependencies["@velr-ai/velr"], version);
  assert.equal(readFileSync(join(staging.root, "addons/gds/README.md"), "utf8"),
    "npm install @velr-ai/velr@1.2.3 @velr-ai/velr-gds@1.2.3\n");
  assert.equal(readFileSync(join(staging.root, "addons/ontology/README.md"), "utf8"),
    "npm install @velr-ai/velr-ontology@1.2.3\n");
});

test("empty selections and missing selected native artifacts fail release preparation", (t) => {
  const staging = fixture(t);
  assert.match(run(staging, []).stderr, /select at least one npm package/);
  rmSync(join(staging.artifacts, "gds-native-linux-aarch64/libvelr_gds.so"));
  const result = run(staging, ["gds"]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /gds-native-linux-aarch64.*libvelr_gds\.so/);
  assert.equal(run(staging, ["importer"]).status, 0);
});
