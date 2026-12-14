#!/usr/bin/env node
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const RUNTIME_PACKAGES = [
  {
    dir: "darwin-arm64",
    name: "@velr-ai/runtime-darwin-arm64",
    description: "Velr native runtime for macOS arm64",
    rustDir: "macos-aarch64",
    file: "libvelrc.dylib",
    os: ["darwin"],
    cpu: ["arm64"]
  },
  {
    dir: "darwin-x64",
    name: "@velr-ai/runtime-darwin-x64",
    description: "Velr native runtime for macOS x64",
    rustDir: "macos-x86_64",
    file: "libvelrc.dylib",
    os: ["darwin"],
    cpu: ["x64"]
  },
  {
    dir: "linux-x64-gnu",
    name: "@velr-ai/runtime-linux-x64-gnu",
    description: "Velr native runtime for Linux x64 GNU",
    rustDir: "linux-x86_64",
    file: "libvelrc.so",
    os: ["linux"],
    cpu: ["x64"],
    libc: ["glibc"]
  },
  {
    dir: "linux-arm64-gnu",
    name: "@velr-ai/runtime-linux-arm64-gnu",
    description: "Velr native runtime for Linux arm64 GNU",
    rustDir: "linux-aarch64",
    file: "libvelrc.so",
    os: ["linux"],
    cpu: ["arm64"],
    libc: ["glibc"]
  },
  {
    dir: "win32-x64-msvc",
    name: "@velr-ai/runtime-win32-x64-msvc",
    description: "Velr native runtime for Windows x64 MSVC",
    rustDir: "windows-x86_64",
    file: "velrc.dll",
    os: ["win32"],
    cpu: ["x64"]
  }
];

const DRIVER_PACKAGE_NAME = "@velr-ai/velr";

const ADDONS = [
  { dir: "gds", input: "gds", artifact: "gds-native", library: "velr_gds" },
  { dir: "import", input: "importer", artifact: "velr-import-native", library: "velr_import_native" },
  { dir: "ontology", input: "ontology", artifact: "velr-ontology-native", library: "velr_ontology" }
];

function parseArgs(argv) {
  const args = new Map();
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith("--")) throw new Error(`unexpected argument: ${arg}`);
    const key = arg.slice(2);
    const value = argv[i + 1];
    if (!value || value.startsWith("--")) throw new Error(`missing value for --${key}`);
    args.set(key, value);
    i += 1;
  }
  return args;
}

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function writeJson(path, value) {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

function required(args, key) {
  const value = args.get(key);
  if (!value) throw new Error(`missing required --${key}`);
  return value;
}

function normalizeRepo(repo) {
  return repo.replace(/^https:\/\/github\.com\//, "").replace(/\.git$/, "");
}

function assertFile(path) {
  if (!existsSync(path)) throw new Error(`missing required file: ${path}`);
}

function includes(args, target, fallback = false) {
  const value = args.get(`include-${target}`);
  if (value === undefined) return fallback;
  if (value === "true") return true;
  if (value === "false") return false;
  throw new Error(`--include-${target} must be true or false`);
}

function repository(publicRepo, directory) {
  const entry = { type: "git", url: `https://github.com/${publicRepo}.git` };
  if (directory) entry.directory = directory;
  return entry;
}

function runtimeLockPackage(runtime, version) {
  const entry = {
    version,
    license: "LicenseRef-Velr-Runtime-Binary-Redistribution-License",
    optional: true,
    os: runtime.os,
    cpu: runtime.cpu,
    engines: {
      node: ">=22"
    }
  };
  if (runtime.libc) entry.libc = runtime.libc;
  return entry;
}

function patchDriverPackage(root, version, publicRepo) {
  const packagePath = join(root, "package.json");
  const pkg = readJson(packagePath);
  pkg.name = DRIVER_PACKAGE_NAME;
  pkg.version = version;
  pkg.license = "MIT";
  pkg.repository = repository(publicRepo);
  pkg.bugs = {
    url: `https://github.com/${publicRepo}/issues`
  };
  pkg.optionalDependencies = Object.fromEntries(
    RUNTIME_PACKAGES.map((runtime) => [runtime.name, version])
  );
  writeJson(packagePath, pkg);

  const lockPath = join(root, "package-lock.json");
  if (!existsSync(lockPath)) return;
  const lock = readJson(lockPath);
  lock.name = DRIVER_PACKAGE_NAME;
  lock.version = version;
  if (lock.packages?.[""]) {
    lock.packages[""].name = DRIVER_PACKAGE_NAME;
    lock.packages[""].version = version;
    lock.packages[""].license = "MIT";
    lock.packages[""].optionalDependencies = pkg.optionalDependencies;
    for (const runtime of RUNTIME_PACKAGES) {
      lock.packages[`node_modules/${runtime.name}`] = runtimeLockPackage(runtime, version);
    }
  }
  writeJson(lockPath, lock);
}

function patchInstallReadme(root, version, packages) {
  const path = join(root, "README.md");
  const readme = readFileSync(path, "utf8");
  const install = new RegExp(`^npm install ${packages.map((name) => `${name}(?:@\\S+)?`).join(" ")}$`, "gm");
  if (readme.match(install)?.length !== 1) {
    throw new Error(`${path}: expected one install command for ${packages.join(" ")}`);
  }
  const dependencies = packages.map((name) => `${name}@${version}`);
  writeFileSync(path, readme.replace(install, `npm install ${dependencies.join(" ")}`));
}

function runtimePackageJson(runtime, version, publicRepo, directory, notices) {
  const pkg = {
    name: runtime.name,
    version,
    description: runtime.description,
    license: notices.length
      ? "LicenseRef-Velr-Runtime-Binary-Redistribution-License AND Apache-2.0"
      : "LicenseRef-Velr-Runtime-Binary-Redistribution-License",
    repository: repository(publicRepo, directory),
    bugs: {
      url: `https://github.com/${publicRepo}/issues`
    },
    os: runtime.os,
    cpu: runtime.cpu,
    engines: {
      node: ">=22"
    },
    files: ["prebuilt", "README.md", "LICENSE.runtime", ...notices],
    publishConfig: {
      access: "public"
    }
  };
  if (runtime.libc) pkg.libc = runtime.libc;
  return pkg;
}

function runtimeReadme(runtime, parent) {
  return `# ${runtime.name}

${runtime.description}.

This package contains the compiled native library. Installing \`${parent}\` installs this optional dependency on the matching platform.

See \`LICENSE.runtime\` for the binary redistribution terms.
`;
}

function prepareRuntime(root, runtime, src, directory, parent, version, publicRepo, notices = []) {
  assertFile(src);
  const dir = join(root, directory);
  const prebuilt = join(dir, "prebuilt");
  mkdirSync(prebuilt, { recursive: true });
  cpSync(src, join(prebuilt, runtime.file));
  cpSync(join(root, "LICENSE.runtime"), join(dir, "LICENSE.runtime"));
  for (const notice of notices) cpSync(notice, join(dir, basename(notice)));
  writeFileSync(join(dir, "README.md"), runtimeReadme(runtime, parent));
  const pkg = runtimePackageJson(runtime, version, publicRepo, directory, notices.map((notice) => basename(notice)));
  writeJson(join(dir, "package.json"), pkg);
  return { name: runtime.name, directory };
}

function prepareDriver(root, runtimeRoot, version, publicRepo) {
  patchInstallReadme(root, version, [DRIVER_PACKAGE_NAME]);
  patchDriverPackage(root, version, publicRepo);
  rmSync(join(root, "runtime"), { recursive: true, force: true });
  const packages = RUNTIME_PACKAGES.map((runtime) => prepareRuntime(
    root, runtime, join(runtimeRoot, runtime.rustDir, "prebuilt", runtime.file),
    `runtime/${runtime.dir}`, DRIVER_PACKAGE_NAME, version, publicRepo
  ));
  return [...packages, { name: DRIVER_PACKAGE_NAME, directory: "." }];
}

function addonLibrary(runtime, library) {
  if (runtime.os[0] === "darwin") return `lib${library}.dylib`;
  if (runtime.os[0] === "linux") return `lib${library}.so`;
  return `${library}.dll`;
}

function prepareAddon(root, addon, artifacts, version, publicRepo, notices) {
  const name = `@velr-ai/velr-${addon.dir}`;
  const directory = `addons/${addon.dir}`;
  const dir = join(root, directory);
  const manifest = join(dir, "package.json");
  const pkg = readJson(manifest);
  if (pkg.name !== name) throw new Error(`expected ${name} in ${manifest}`);
  const runtimes = RUNTIME_PACKAGES.map((runtime) => ({
    ...runtime,
    name: `${name}-${runtime.dir}`,
    file: addonLibrary(runtime, addon.library),
    description: `${pkg.description} for ${runtime.os[0]} ${runtime.cpu[0]}`
  }));
  pkg.version = version;
  pkg.repository = repository(publicRepo, directory);
  pkg.bugs = { url: `https://github.com/${publicRepo}/issues` };
  pkg.publishConfig = { access: "public" };
  pkg.optionalDependencies = Object.fromEntries(runtimes.map((runtime) => [runtime.name, version]));
  const install = [name];
  if (pkg.peerDependencies?.[DRIVER_PACKAGE_NAME]) {
    pkg.peerDependencies[DRIVER_PACKAGE_NAME] = version;
    install.unshift(DRIVER_PACKAGE_NAME);
  }
  patchInstallReadme(dir, version, install);
  writeJson(manifest, pkg);
  cpSync(join(root, "LICENSE"), join(dir, "LICENSE"));
  cpSync(join(root, "addons", "native.mjs"), join(dir, "native.mjs"));

  rmSync(join(dir, "runtime"), { recursive: true, force: true });
  const packages = runtimes.map((runtime) => prepareRuntime(
    root, runtime, join(artifacts, `${addon.artifact}-${runtime.rustDir}`, runtime.file),
    `${directory}/runtime/${runtime.dir}`, name, version, publicRepo, notices
  ));
  return [...packages, { name, directory }];
}

const args = parseArgs(process.argv.slice(2));
const root = resolve(args.get("root") ?? fileURLToPath(new URL("..", import.meta.url)));
const version = required(args, "version");
const publicRepo = normalizeRepo(required(args, "public-repo"));
const runtimeRoot = resolve(required(args, "runtime-root"));
const sourceCommit = args.get("source-commit");
const includeCore = includes(args, "core", true);
const addons = ADDONS.filter((addon) => includes(args, addon.input));

if (!/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(version)) {
  throw new Error(`version must be an npm semver without leading v, got: ${version}`);
}
if (!/^[\w.-]+\/[\w.-]+$/.test(publicRepo)) {
  throw new Error(`invalid GitHub repository: ${publicRepo}`);
}
if (sourceCommit && !/^[a-f0-9]{40}$/.test(sourceCommit)) {
  throw new Error("--source-commit must be a full Git commit SHA");
}
if (!includeCore && !addons.length) throw new Error("select at least one npm package");
const artifacts = addons.length ? resolve(required(args, "artifacts-root")) : undefined;
const ontologyNotices = addons.some((addon) => addon.dir === "ontology")
  ? ["LICENSE-APACHE-2.0", "NOTICE.schemas"].map((file) =>
    join(resolve(required(args, "ontology-notices-root")), file))
  : [];

assertFile(join(root, "package.json"));
assertFile(join(root, "LICENSE.runtime"));

// All selections use the driver and its binaries for local tests. The manifest
// controls which packages are published.
const driver = prepareDriver(root, runtimeRoot, version, publicRepo);
const packages = includeCore ? driver : [];
for (const addon of addons) {
  packages.push(...prepareAddon(root, addon, artifacts, version, publicRepo,
    addon.dir === "ontology" ? ontologyNotices : []));
}
if (sourceCommit) {
  writeJson(join(root, ".velr-npm-release.json"), { version, sourceCommit, packages });
}

console.log(`Prepared ${packages.length} npm packages from ${basename(root)} at ${version} for ${publicRepo}.`);
