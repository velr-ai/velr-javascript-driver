import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

test("the published README installs the staged npm package version", (t) => {
  const staging = mkdtempSync(join(tmpdir(), "velr-npm-release-"));
  t.after(() => rmSync(staging, { recursive: true, force: true }));
  const root = join(staging, "package");
  const runtimeRoot = join(staging, "runtimes");
  mkdirSync(root);
  for (const name of ["README.md", "package.json", "LICENSE.runtime"]) {
    copyFileSync(new URL(`../${name}`, import.meta.url), join(root, name));
  }
  for (const [platform, file] of [
    ["macos-aarch64", "libvelrc.dylib"],
    ["macos-x86_64", "libvelrc.dylib"],
    ["linux-aarch64", "libvelrc.so"],
    ["linux-x86_64", "libvelrc.so"],
    ["windows-x86_64", "velrc.dll"]
  ]) {
    const prebuilt = join(runtimeRoot, platform, "prebuilt");
    mkdirSync(prebuilt, { recursive: true });
    writeFileSync(join(prebuilt, file), "test runtime");
  }
  const prepare = fileURLToPath(new URL("prepare-public-release.mjs", import.meta.url));
  for (const version of ["1.2.3", "1.2.4-rc.1"]) {
    execFileSync(process.execPath, [
      prepare, "--root", root, "--version", version, "--runtime-root", runtimeRoot,
      "--public-repo", "velr-ai/velr-js-driver"
    ]);
    const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    const readme = readFileSync(join(root, "README.md"), "utf8");
    assert.equal(manifest.version, version);
    assert.equal(readme.match(/^npm install @velr-ai\/velr.*$/gm)?.[0],
      `npm install ${manifest.name}@${manifest.version}`);
    assert.ok(readme.includes("npm install apache-arrow"));
  }
});
