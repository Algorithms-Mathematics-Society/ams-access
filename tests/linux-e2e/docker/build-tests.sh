#!/bin/bash
# Runs in the `build` image. Compiles the test programs of the app and of platform-rs
# from the read-only checkout at /src, for scripts/system-tests/gnome-overview/lab.sh.
set -euo pipefail

export CARGO_HOME=/work/cargo CARGO_TARGET_DIR=/work/target CARGO_PROFILE_DEV_DEBUG=0
/src/tests/linux-e2e/docker/copy-source.sh
cd /work/tree
# tauri-build wants to see what a package would contain. A test needs nothing of it.
helpers=apps/desktop/src-tauri/helpers
mkdir -p apps/web/out "$helpers/appimage"
touch "$helpers/ams-access-networkhelper" "$helpers/ams-linux-voice-worker"
for package in platform-rs ams-access; do
  program=$(cargo test --locked --no-run --lib --package "$package" --message-format=json |
    sed -n 's/.*"executable":"\([^"]*\)".*/\1/p' | tail -1)
  install -m 755 "$program" "/out/$package"
done
