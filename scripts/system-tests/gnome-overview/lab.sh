#!/bin/bash
# Builds the two test programs run.sh needs and runs it, all in containers: the shell,
# its settings and the windows never meet the desktop of this computer. For a look by
# hand on a computer with GNOME, run.sh alone is enough.
set -euo pipefail

root=$(cd "$(dirname "$0")/../../.." && pwd)
built_on=22.04
# The shell of 22.04 does not run without a screen.
ubuntu=24.04
out=$(mktemp -d)
trap 'rm -rf "$out"' EXIT
# The candidate of the container reads it, and may have another number than this user.
chmod 755 "$out"

"$root/tests/linux-e2e/docker/image.sh" build "$built_on"
"$root/tests/linux-e2e/docker/image.sh" gnome "$ubuntu"
docker run --rm --cpus "${BUILD_CPUS:-4}" --env "CARGO_BUILD_JOBS=${BUILD_CPUS:-4}" \
  --volume "$root:/src:ro" --volume "$out:/out" \
  --volume "ams-linux-e2e-work-$built_on:/work" \
  "ams-linux-e2e-build:$built_on" /src/tests/linux-e2e/docker/build-tests.sh
# The shell ends without a system bus: root starts it and is then the candidate. An
# empty /run, because its folder `systemd/seats` would promise a login service.
docker run --rm --init --network none --cap-drop ALL --cap-add SETUID --cap-add SETGID \
  --security-opt no-new-privileges --shm-size 1g --ulimit core=0 \
  --tmpfs /run --tmpfs /tmp/.X11-unix:mode=1777 --env GNOME_SHELL_SESSION_MODE=ubuntu \
  --volume "$root/scripts:/scripts:ro" --volume "$out:/tests:ro" "ams-linux-e2e-gnome:$ubuntu" \
  sh -c 'mkdir /run/dbus && dbus-daemon --system --fork &&
    exec setpriv --reuid candidate --regid candidate --clear-groups "$@"' sh \
  /scripts/system-tests/gnome-overview/run.sh /tests/platform-rs /tests/ams-access
