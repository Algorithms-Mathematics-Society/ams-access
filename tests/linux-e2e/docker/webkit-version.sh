#!/bin/sh
# webkit-version.sh <version>: whatever apt installs of WebKitGTK from now on has exactly this
# version, as on a system that never took an update. Without a version: the newest, as usual.
set -eu
[ -n "${1:-}" ] || exit 0
printf 'Package: src:webkit2gtk\nPin: version %s\nPin-Priority: 1001\n' "$1" \
  >/etc/apt/preferences.d/webkit-version
