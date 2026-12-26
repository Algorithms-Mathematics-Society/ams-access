#!/bin/sh
# webkit-version.sh <version> [newest]: whatever apt installs of WebKitGTK from now on has
# exactly this version, as on a system that never took an update. Without a version: the
# newest, as usual.
set -eu
[ -n "${1:-}" ] || exit 0
printf 'Package: src:webkit2gtk\nPin: version %s\nPin-Priority: 1001\n' "$1" \
  >/etc/apt/preferences.d/webkit-version
# Such a system has its first Mesa as well, except with "newest". A newer one hands out
# pictures in a way that this WebKitGTK cannot take without a graphics device, and a container
# has none: each picture is kept, and after about 1,440 of them the memory of the computer is
# full and the system ends the page.
[ "${2:-}" != newest ] || exit 0
printf '\nPackage: src:mesa\nPin: version 24.0.5-1ubuntu1\nPin-Priority: 1001\n' \
  >>/etc/apt/preferences.d/webkit-version
