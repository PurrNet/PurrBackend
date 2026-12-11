#!/bin/sh
# Starts Valkey with the password from the Fly secret VALKEY_PASSWORD. Without one it refuses to start: an open
# Valkey on the private network would let any app of the org spend or reset the backend's rate limits.
set -eu
if [ -z "${VALKEY_PASSWORD:-}" ]; then
  echo "VALKEY_PASSWORD is not set: refusing to start without a password" >&2
  exit 1
fi
# Written to a file, so the password is never on the command line (visible in the process list).
umask 077
printf 'requirepass %s\n' "$VALKEY_PASSWORD" > /tmp/valkey.conf
# Rate-limit windows last a minute: nothing is worth keeping across a restart, so nothing is saved to disk. Every key
# has a TTL, so when memory is full the ones closest to expiring go first.
exec valkey-server /tmp/valkey.conf \
  --bind '* -::*' \
  --port 6379 \
  --save '' \
  --appendonly no \
  --maxmemory 160mb \
  --maxmemory-policy volatile-ttl
