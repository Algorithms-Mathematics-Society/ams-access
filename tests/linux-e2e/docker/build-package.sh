#!/bin/bash
# Runs in the `build` image. Compiles the .deb a candidate installs from the
# read-only checkout at /src and leaves it in /out. The release profile and
# beforeBuildCommand are the shipped ones.
set -euo pipefail

export CARGO_HOME=/work/cargo
export CARGO_TARGET_DIR=/work/target pnpm_config_store_dir=/work/pnpm-store CI=true

/src/tests/linux-e2e/docker/copy-source.sh
cd /work/tree
pnpm install --frozen-lockfile
desktop=apps/desktop/src-tauri

package() {
  local name=$1 bundles=$2
  shift 2
  rm -rf "$CARGO_TARGET_DIR/release/bundle"
  (cd apps/desktop && pnpm tauri build --bundles "$bundles" "$@")
  install -D -m 644 "$CARGO_TARGET_DIR"/release/bundle/deb/*.deb "/out/$name.deb"
  # For scenarios/appimage.py. ci.yml builds and validates the .rpm as well.
  if [[ $bundles == *appimage* ]]; then
    install -m 755 "$CARGO_TARGET_DIR"/release/bundle/appimage/*.AppImage "/out/$name.AppImage"
  fi
}

# WebDriver can only drive a build made for it. The one candidates get is built
# too, for the scenario that proves it cannot be driven.
if [ "${LAB_PACKAGES:-all}" = driven ]; then
  package ams-access deb --features webdriver
else
  package ams-access deb,appimage --features webdriver
  package shipped deb
fi

# What the page may ask of the app, for scenarios/commands.py.
sed -n '/generate_handler!\[/,/\])/p' $desktop/src/lib.rs | grep -oE '[a-z_]+,$' | tr -d , >/out/commands.txt
cp $desktop/gen/schemas/acl-manifests.json $desktop/capabilities/main.json /out/
chown --reference=/out /out/*
