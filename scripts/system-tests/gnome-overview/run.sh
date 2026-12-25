#!/bin/bash
# The exam against a real GNOME Shell without a screen: the guard of its overview,
# and the way back when another program got in front.
# Nothing of the desktop in use is touched: own bus, own home, own settings.
#   run.sh <test binary of platform-rs> [<test binary of the app>]
# The second one is needed for the way back.
set -u
here=$(cd "$(dirname "$0")" && pwd)

in_own_desktop() {
  local home result=0
  home=$(mktemp -d)
  mkdir -m 700 "$home/run"
  env -u DISPLAY -u WAYLAND_DISPLAY HOME="$home" XDG_RUNTIME_DIR="$home/run" \
    XDG_CONFIG_HOME="$home/config" XDG_DATA_HOME="$home/data" XDG_CACHE_HOME="$home/cache" \
    GSETTINGS_BACKEND=memory NO_AT_BRIDGE=1 GVFS_DISABLE_FUSE=1 \
    timeout 60 dbus-run-session -- "$here/run.sh" inside "$@" 2>"$home/errors.log" || result=1
  if [ "$result" != 0 ]; then
    echo "FAILED: $1 ${*: -1}"
    grep -E 'Error|panicked' "$home/errors.log" | tail -5
  fi
  # The desktop's document service may have mounted its folder there.
  fusermount -uq "$home/run/doc"
  rm -rf --one-file-system "$home"
  return "$result"
}

if [ "${1:-}" != inside ]; then
  guard=$(realpath -e "${1:?the test binary of platform-rs}") || exit 1
  app=${2:+$(realpath -e "$2")} || exit 1
  tests=("swipe.py $guard")
  [ -n "$app" ] && tests+=("front.py $guard $app x11" "front.py $guard $app wayland")
  # Each in a desktop of its own, at the same time.
  jobs=()
  for test in "${tests[@]}"; do
    # shellcheck disable=SC2086 # the words of a test are its arguments
    in_own_desktop $test &
    jobs+=($!)
  done
  result=0
  for job in "${jobs[@]}"; do wait "$job" || result=1; done
  exit "$result"
fi
gnome-shell --headless --wayland --unsafe-mode --virtual-monitor 1280x800 \
  --wayland-display overview-test >"$HOME/shell.log" 2>&1 &
shell=$!
PYTHONDONTWRITEBYTECODE=1 python3 "$here/${2:?}" "${@:3}"
result=$?
kill "$shell"
exit "$result"
