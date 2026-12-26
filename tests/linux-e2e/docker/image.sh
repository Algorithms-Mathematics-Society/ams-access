#!/bin/bash
# image.sh <stage of the Dockerfile> <version of Ubuntu>: builds ams-linux-e2e-<stage>:<version>
# WEBKIT=<version of the package>: with that WebKitGTK in place of the newest. MESA=newest: with
# the newest Mesa all the same, see webkit-version.sh.
set -euo pipefail
here=$(cd "$(dirname "$0")/.." && pwd)
docker build --quiet --target "$1" --build-arg "UBUNTU=$2" --build-arg "WEBKIT=${WEBKIT:-}" --build-arg "MESA=${MESA:-}" --tag "ams-linux-e2e-$1:$2" \
  --build-context "scripts=$here/../../scripts" --file "$here/docker/Dockerfile" "$here" >/dev/null
