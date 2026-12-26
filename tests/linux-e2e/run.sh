#!/bin/bash
# Builds the Linux app from this checkout and drives the real package in a sealed lab.
#
#   tests/linux-e2e/run.sh [scenario pattern ...]
#
# Everything that takes the keyboard, the screen or the network does so in a
# container of its own: no --privileged, no host network, nothing of this
# computer mounted except this checkout, read only. The lab network has no way out.
#
# BUSY_HOST=1 when the computer is loaded with other work, see
# stand_ins/gsettings-server.c. UBUNTU=24.04 for the newer WebKitGTK. The packages
# are built on 22.04 for both, as in release.yml; BUILT_ON changes that.
#
# LAB_PROGRAM=e2e.hunt looks for a page that dies, see e2e/hunt.py. LAB_PROGRAM=build
# only builds the packages. LAB_PACKAGES=driven builds only the one the lab drives.
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
checkout=$(cd "$here/../.." && pwd)
ubuntu=${UBUNTU:-22.04}
built_on=${BUILT_ON:-22.04}
results=${RESULTS:-$here/results}
work=ams-linux-e2e-work-$built_on
lab=ams-linux-e2e-$$

# Rebuilt only when the checkout moved. Uncommitted work has no commit to compare,
# so it is always rebuilt.
build_package() {
  local out=$results/packages commit
  commit=$(git -C "$checkout" rev-parse HEAD)
  [ -z "$(git -C "$checkout" status --porcelain --untracked-files=no)" ] || commit=uncommitted
  if [ "$commit" != uncommitted ] && [ "$(cat "$out/commit" 2>/dev/null)" = "$commit" ]; then
    return
  fi
  mkdir -p "$out"
  echo "Building the packages of $commit, log in $out/build.log"
  docker run --rm --name "$lab-build" --cpus "${BUILD_CPUS:-4}" --env "CARGO_BUILD_JOBS=${BUILD_CPUS:-4}" \
    --env "LAB_PACKAGES=${LAB_PACKAGES:-all}" \
    --volume "$checkout:/src:ro" --volume "$work:/work" --volume "$out:/out" \
    "ams-linux-e2e-build:$built_on" /src/tests/linux-e2e/docker/build-package.sh >"$out/build.log" 2>&1 ||
    { tail -40 "$out/build.log"; return 1; }
  echo "$commit" >"$out/commit"
}

make_certificates() {
  local dir=$1
  openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj "/CN=AMS lab CA" \
    -keyout "$dir/ca.key" -out "$dir/ca.pem" 2>/dev/null
  openssl req -newkey rsa:2048 -nodes -subj "/CN=api.amsaccess.com" \
    -keyout "$dir/server.key" -out "$dir/server.csr" 2>/dev/null
  openssl x509 -req -days 2 -in "$dir/server.csr" -CA "$dir/ca.pem" -CAkey "$dir/ca.key" \
    -CAcreateserial -extfile <(echo "subjectAltName=DNS:api.amsaccess.com") \
    -out "$dir/server.crt" 2>/dev/null
  cat "$dir/server.crt" "$dir/server.key" >"$dir/server.pem"
}

close_lab() {
  docker rm --force "$lab-candidate" "$lab-internet" "$lab-build" >/dev/null 2>&1 || true
  docker network rm "$lab" >/dev/null 2>&1 || true
}

open_lab() {
  docker network create --internal --ipv6 --subnet 10.77.0.0/24 --subnet fd77::/64 "$lab" >/dev/null
  docker run --detach --init --name "$lab-internet" --network "$lab" \
    --ip 10.77.0.10 --ip6 fd77::10 --cap-add NET_ADMIN \
    --volume "$here:/suite:ro" --volume "$results/lab:/lab:ro" --workdir /suite \
    "ams-linux-e2e-run:$ubuntu" /suite/docker/internet.sh >/dev/null
  # NET_ADMIN: the helper's firewall, in this container's own network namespace.
  # The home folder is a small disk of its own, for a scenario that fills it.
  # SYS_PTRACE: the helper identifies its client through /proc/<pid>/exe.
  # udmabuf: makes memory only, for the camera of scenarios/camera.py. Not a camera.
  local memory=()
  [ ! -e /dev/udmabuf ] || memory=(--device /dev/udmabuf)
  docker run --detach --init --name "$lab-candidate" --network "$lab" \
    --cap-add NET_ADMIN --cap-add SYS_PTRACE --cpus "${LAB_CPUS:-2}" --shm-size 1g --ulimit core=0 \
    --sysctl net.ipv6.conf.all.disable_ipv6=0 "${memory[@]}" \
    --tmpfs /home/candidate:uid=1000,gid=1000,mode=0750,size=700m \
    --volume "$here:/suite:ro" --volume "$results/lab:/lab:ro" \
    --volume "$results/packages:/packages:ro" --volume "$results/evidence:/evidence" \
    --workdir /suite --env PYTHONDONTWRITEBYTECODE=1 --env "BUSY_HOST=${BUSY_HOST:-0}" \
    "ams-linux-e2e-run:$ubuntu" sleep infinity >/dev/null
}

mkdir -p "$results/lab" "$results/evidence"
trap close_lab EXIT
"$here/docker/image.sh" build "$built_on"
build_package
[ "${LAB_PROGRAM:-}" != build ] || exit 0
"$here/docker/image.sh" run "$ubuntu"
make_certificates "$results/lab"
open_lab
docker exec --env "LAB_FAULT=${LAB_FAULT:-}" --env "LAB_MEMORY=${LAB_MEMORY:-}" "$lab-candidate" python3 -u -m "${LAB_PROGRAM:-e2e.suite}" "$@"
