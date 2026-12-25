#!/bin/bash
# Copies the read-only checkout at /src to /work/tree, a volume that keeps what was
# compiled for the next run. Only files with other content are copied, and with the time
# of the copy: cargo goes by the time, and an older checkout has older files.
exec rsync -a --checksum --no-times --delete --exclude=/.git --exclude=node_modules \
  --exclude=target --exclude=.next --exclude=/apps/web/out --exclude=.turbo /src/ /work/tree/
