#!/bin/sh
# Give this Mac its network back, whatever the test or the helper is doing.
#
#   restore-network.sh now              restore at once
#   restore-network.sh after SECS DIR   restore after SECS seconds, unless DIR/done
#                                       exists by then; leaves DIR/pid and DIR/fired
#
# Runs as root and depends on nothing the test tests. Without it a mistake in
# the rules would cut a hosted runner off from GitHub and lose the job.
set -u

PFCTL="${PFCTL:-/sbin/pfctl}"
LAUNCHCTL="${LAUNCHCTL:-/bin/launchctl}"

restore() {
  # The helper first, so that it cannot load the rules again.
  "$LAUNCHCTL" bootout system/com.ams.access.networkhelper 2>/dev/null
  "$PFCTL" -a com.apple/amsaccess.proctor -F all 2>/dev/null
  # -d stops filtering altogether, in case the anchor could not be emptied.
  "$PFCTL" -d 2>/dev/null
  return 0
}

case "${1:-}" in
now)
  restore
  ;;
after)
  seconds="$2"
  state="$3"
  echo "$$" >"$state/pid"
  while [ "$seconds" -gt 0 ]; do
    [ -e "$state/done" ] && exit 0
    sleep 1
    seconds=$((seconds - 1))
  done
  restore
  : >"$state/fired"
  ;;
*)
  echo "usage: $0 now | after SECONDS STATE_DIR" >&2
  exit 2
  ;;
esac
