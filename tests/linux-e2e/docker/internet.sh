#!/bin/sh
# One container plays every other machine: each gets an address of its own.
set -e
for address in 10.77.0.20/24 10.77.0.53/24 10.77.0.54/24 43.204.79.244/32; do
  ip address add "$address" dev eth0
done
for address in fd77::20/64 fd77::53/64; do
  ip -6 address add "$address" dev eth0 nodad
done
exec python3 -B -u -m e2e.internet /lab/server.pem
