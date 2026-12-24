#!/bin/bash
# The guard of the GNOME overview against a real GNOME Shell without a screen.
# Nothing of the desktop in use is touched: own bus, own home, own settings.
#   run.sh <test binary of platform-rs>
set -u
here=$(cd "$(dirname "$0")" && pwd)
if [ "${1:-}" != inside ]; then
  binary=$(realpath "${1:?the test binary of platform-rs}")
  home=$(mktemp -d)
  # The desktop's document service may have mounted its folder there.
  trap 'fusermount -uq "$home/run/doc"; rm -rf --one-file-system "$home"' EXIT
  mkdir -m 700 "$home/run"
  env -u DISPLAY -u WAYLAND_DISPLAY HOME="$home" XDG_RUNTIME_DIR="$home/run" \
    XDG_CONFIG_HOME="$home/config" XDG_DATA_HOME="$home/data" XDG_CACHE_HOME="$home/cache" \
    GSETTINGS_BACKEND=memory NO_AT_BRIDGE=1 GVFS_DISABLE_FUSE=1 \
    timeout 60 dbus-run-session -- "$here/run.sh" inside "$binary" 2>"$home/bus.log"
  exit
fi
gnome-shell --headless --wayland --no-x11 --unsafe-mode --virtual-monitor 1280x800 \
  --wayland-display overview-test >"$HOME/shell.log" 2>&1 &
shell=$!
python3 "$here/swipe.py" "$2"
result=$?
kill "$shell"
exit "$result"
