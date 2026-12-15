#!/usr/bin/env bash
set -euo pipefail

inventory="$1"
smoke_dir="$(mktemp -d)"
trap 'rm -rf "$smoke_dir"' EXIT
platform="$(node -p 'process.platform + "-" + process.arch')"
case "$platform" in
  linux-*) platform="$platform-gnu" ;;
  win32-*) platform="$platform-msvc" ;;
esac

# Always install the pinned driver and matching runtime for the smoke tests.
npm pack . --pack-destination "$smoke_dir"
npm pack "./runtime/$platform" --pack-destination "$smoke_dir"
cp scripts/smoke-packaged-cancellation.mjs "$smoke_dir/"

gds=false
while IFS=$'\t' read -r name version directory; do
  case "$directory" in
    addons/*/runtime/"$platform")
      npm pack "./$directory" --pack-destination "$smoke_dir" ;;
    addons/gds)
      gds=true
      npm pack "./$directory" --pack-destination "$smoke_dir" ;;
    addons/import|addons/ontology)
      npm pack "./$directory" --pack-destination "$smoke_dir"
      cp "$directory/test/native.test.mjs" "$smoke_dir/${directory#addons/}.test.mjs" ;;
  esac
done < "$inventory"

cd "$smoke_dir"
unset VELR_RUNTIME_PATH VELR_NATIVE_LIBRARY VELR_LIB
unset VELR_GDS_LIBRARY VELR_IMPORT_LIBRARY VELR_ONTOLOGY_LIBRARY
npm init -y >/dev/null
npm install --no-audit --no-fund ./*.tgz
node smoke-packaged-cancellation.mjs

if [[ "$gds" == true ]]; then
  node --input-type=commonjs <<'JS'
const { Velr } = require("@velr-ai/velr");

(async () => {
  const { Gds } = await import("@velr-ai/velr-gds");
  const db = Velr.open(null, { extensions: [new Gds()] });
  try {
    if (!db.query("RETURN gds.version() AS version")[0]?.version) {
      throw new Error("GDS function unavailable in the installed package");
    }
  } finally {
    db.close();
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
JS
fi

for addon in import ontology; do
  if [[ -f "$addon.test.mjs" ]]; then
    node --input-type=commonjs -e 'import(process.argv[1]).catch(error => { throw error; })' "@velr-ai/velr-$addon"
    node --test "$addon.test.mjs"
  fi
done
