#!/bin/bash
# assets.sh <folder>: the page with the detectors as the app ships them. Needs `pnpm install`.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
web=$here/../../../apps/web
out=$1
mkdir -p "$out/mediapipe" "$out/tf"
node "$web/scripts/setup-tfjs-wasm.mjs"
node "$web/scripts/setup-blazeface-model.mjs"
node "$web/scripts/setup-mediapipe.mjs"
cp -r "$web/public/tfjs-wasm" "$web/public/models" "$out/"
cp -r "$web/public/mediapipe/wasm" "$web/public/mediapipe/efficientdet_lite0.tflite" "$out/mediapipe/"
modules=$web/node_modules
cp "$modules/@mediapipe/tasks-vision/vision_bundle.mjs" "$out/mediapipe/"
# The plain files of the packages, with the versions of the lockfile. The app has the same
# code through its bundler.
for file in tf-core tf-converter tf-backend-wasm tf-backend-cpu blazeface; do
  found=$(find "$here/../../../node_modules/.pnpm" -type f \
    \( -path "*/dist/$file.min.js" -o -path "*/dist/$file.min.umd.js" \) | sort | head -1)
  [ -n "$found" ] || { echo "no $file.min.js among the packages" >&2; exit 1; }
  cp "$found" "$out/tf/$file.min.js"
done
cp "$here/page.html" "$out/"
