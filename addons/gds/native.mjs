import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";

const require = createRequire(import.meta.url);
const supported = {
  "darwin/arm64": "darwin-arm64",
  "darwin/x64": "darwin-x64",
  "linux/arm64": "linux-arm64-gnu",
  "linux/x64": "linux-x64-gnu",
  "win32/x64": "win32-x64-msvc"
};

export function resolveAddon(addon, libraryNames) {
  const variable = `VELR_${addon.toUpperCase()}_LIBRARY`;
  const override = process.env[variable];
  if (override) {
    const path = resolve(override);
    if (!existsSync(path)) throw new Error(`${variable} points to a missing library: ${path}`);
    return path;
  }

  const platform = `${process.platform}/${process.arch}`;
  const runtime = supported[platform];
  if (!runtime) throw new Error(`Velr ${addon} has no runtime for ${platform}. Set ${variable} to a compatible library.`);
  const packageName = `@velr-ai/velr-${addon}-${runtime}`;
  let manifest;
  try {
    manifest = require.resolve(`${packageName}/package.json`);
  } catch (cause) {
    throw new Error(`Velr ${addon} requires ${packageName}. Install optional dependencies or set ${variable} to a compatible library.`, { cause });
  }
  const path = join(dirname(manifest), "prebuilt", libraryNames[process.platform]);
  if (!existsSync(path)) throw new Error(`Velr ${addon} runtime is missing from ${packageName}: ${path}`);
  return path;
}

export function loadAddon(addon, libraryNames) {
  const prefix = `velr_${addon}`;
  const input = addon === "import" ? ["str", "void *", "void *"] : ["str"];
  const extra = addon === "import" ? [null, null] : [];
  let binding;
  return (request) => {
    if (!binding) {
      const path = resolveAddon(addon, libraryNames);
      try {
        const koffi = require("koffi");
        const library = koffi.load(path);
        const version = library.func(`${prefix}_abi_version`, "uint32_t", [])();
        if (version !== 1) throw new Error(`expected ABI version 1, found ${version}`);
        const run = library.func(`${prefix}_run_v1`, "void *", input);
        const free = library.func(`${prefix}_free_v1`, "void", ["void *"]);
        binding = { koffi, library, run, free };
      } catch (cause) {
        throw new Error(`Unable to load ${path}: ${cause.message}`, { cause });
      }
    }
    const { koffi, run, free } = binding;
    const response = run(JSON.stringify(request), ...extra);
    if (!response) throw new Error("Native library returned no response.");
    try {
      return JSON.parse(koffi.decode(response, "char", -1), (_, value, context) => {
        if (typeof value === "number" && !Number.isSafeInteger(value) && /^-?\d+$/.test(context?.source)) {
          return BigInt(context.source);
        }
        return value;
      });
    } finally {
      free(response);
    }
  };
}
