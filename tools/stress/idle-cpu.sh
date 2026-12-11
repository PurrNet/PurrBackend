#!/bin/sh
# The backend's CPU while nobody uses it, inside the harness's image beside its stores (tools/stress/docker.sh starts
# them). Starts the backend as the harness does (production stores, Valkey limits), lets it settle, then reads its own
# CPU time from /proc over IDLE_SECONDS. PROBE=1 adds the harness's probe (tools/stress/server-probe.ts), to see what
# measuring costs.
#
#   docker run --rm --network container:purr-stress-net --entrypoint sh purr-backend-stress tools/stress/idle-cpu.sh
set -eu
IDLE_SECONDS="${IDLE_SECONDS:-60}"
DATA_DIR="$(mktemp -d)"
export PORT=47641 HOST=127.0.0.1 PURR_BACKEND_DATA_DIR="$DATA_DIR" PURR_BACKEND_IDENTITY=local \
  PURR_BACKEND_LOCAL_PROJECTS="pk_pub_idle=00000000-0000-4000-8000-0000000057e5" PURR_BACKEND_LOCAL_PROVIDERS=system-uuid \
  PURR_BACKEND_DATABASE_URL="postgresql://purrnet:secret@127.0.0.1:5432/purrnet" PURR_BACKEND_DATABASE_TLS=off \
  PURR_BACKEND_DATABASE_SCHEMA=purr_idle PURR_BACKEND_VALKEY_URL="redis://127.0.0.1:6379" PURR_BACKEND_VALKEY_PREFIX="purr-idle:" \
  PURR_BACKEND_S3_ENDPOINT="http://127.0.0.1:8000" PURR_BACKEND_S3_REGION=us-east-1 PURR_BACKEND_S3_BUCKET=purr-idle \
  PURR_BACKEND_S3_ACCESS_KEY_ID=accessKey1 PURR_BACKEND_S3_SECRET_ACCESS_KEY=verySecretKey1 STRESS_PROBE_NONCE=idle
if [ "${PROBE:-0}" = "1" ]; then
  node --import ./tools/stress/server-probe.ts src/main.ts >/dev/null 2>&1 &
else
  node src/main.ts >/dev/null 2>&1 &
fi
PID=$!
# Ready once /health answers, then 10 s more so start-up work (migrations, first connections) is over.
i=0
until node -e 'fetch("http://127.0.0.1:47641/health").then(r=>process.exit(r.ok?0:1),()=>process.exit(1))'; do
  i=$((i + 1)); [ "$i" -gt 60 ] && { echo "backend did not start" >&2; kill "$PID"; exit 1; }; sleep 1
done
sleep 10
ticks() { awk '{ print $14 + $15 }' "/proc/$PID/stat"; }
HZ="$(getconf CLK_TCK)"
FROM="$(ticks)"
sleep "$IDLE_SECONDS"
TO="$(ticks)"
kill "$PID"
awk -v t=$((TO - FROM)) -v hz="$HZ" -v s="$IDLE_SECONDS" -v p="${PROBE:-0}" \
  'BEGIN { printf "idle backend, probe=%s: %.2f%% of a core over %d s\n", p, 100 * t / hz / s, s }'
