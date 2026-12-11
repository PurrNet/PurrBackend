#!/bin/sh
# The stress harness on Linux in Docker, with production stores of its own (tools/stress/Dockerfile).
#
#   sh tools/stress/docker.sh -- <harness options>     build the image, start the stores (once), run the harness
#   sh tools/stress/docker.sh --down                    remove the stores
#   STRESS_DB=pooler sh tools/stress/docker.sh -- ...   the database behind PgBouncer in transaction mode with 15
#                                                       connections to PostgreSQL, as production's Supabase pooler
#   sh tools/stress/db-latency.sh 13 6432               production's 13 ms database round trip (off: no delay)
#
# Every container joins the network namespace of one holder container, so PostgreSQL, S3, Valkey and the backend
# are all on 127.0.0.1 there, as test/integration.env has them on this machine, and nothing is published to the host.
# Reports land in .data-stress/linux/ of this repository.
set -eu
cd "$(dirname "$0")/../.."
NET=purr-stress-net

CONTAINERS="purr-stress-db purr-stress-s3 purr-stress-valkey purr-stress-pooler"
if [ "${1:-}" = "--down" ]; then
  # shellcheck disable=SC2086
  docker rm -f $CONTAINERS "$NET" >/dev/null 2>&1 || true
  exit 0
fi
[ "${1:-}" = "--" ] && shift

running() { [ "$(docker inspect -f '{{.State.Running}}' "$1" 2>/dev/null)" = "true" ]; }
if ! running "$NET"; then
  # shellcheck disable=SC2086
  docker rm -f $CONTAINERS "$NET" >/dev/null 2>&1 || true
  docker run -d --name "$NET" alpine:3.20 sleep infinity >/dev/null
fi
running purr-stress-db || { docker rm -f purr-stress-db >/dev/null 2>&1 || true; docker run -d --name purr-stress-db --network "container:$NET" \
  -e POSTGRES_USER=purrnet -e POSTGRES_PASSWORD=secret -e POSTGRES_DB=purrnet postgres:16-alpine >/dev/null; }
running purr-stress-s3 || { docker rm -f purr-stress-s3 >/dev/null 2>&1 || true; docker run -d --name purr-stress-s3 --network "container:$NET" \
  -e S3BACKEND=mem -e REMOTE_MANAGEMENT_DISABLE=1 \
  zenko/cloudserver@sha256:b53e57829cf7df357323e60a19c9f98d2218f1b7ccb1d7cea5761a5a227a9ee3 >/dev/null; } # 8.2.20
running purr-stress-valkey || { docker rm -f purr-stress-valkey >/dev/null 2>&1 || true; docker run -d --name purr-stress-valkey --network "container:$NET" \
  valkey/valkey:8.1-alpine >/dev/null; }

# Wait until PostgreSQL, Valkey and S3 answer inside the namespace (S3 answers any HTTP status once it is up).
s3_up() { docker exec "$NET" wget -q -S -O /dev/null -T 2 http://127.0.0.1:8000/ 2>&1 | grep -q 'HTTP/'; }
i=0
until docker exec purr-stress-db pg_isready -h 127.0.0.1 -U purrnet >/dev/null 2>&1 &&
  docker exec purr-stress-valkey valkey-cli ping >/dev/null 2>&1 && s3_up; do
  i=$((i + 1))
  [ "$i" -gt 60 ] && { echo "the stores did not come up in 2 minutes" >&2; exit 1; }
  sleep 2
done

# Every run starts from empty tables: rows left by earlier runs would make later runs slower and runs incomparable.
# Only this setup's own throwaway database (purr-stress-db), and only the harness's schema. The role carries the
# statement_timeout a transaction pooler needs (the backend refuses to start behind one without it, as production's
# role has it): harmless without the pooler, where the backend sets its own per session.
docker exec purr-stress-db psql -q -U purrnet -d purrnet -c "DROP SCHEMA IF EXISTS purr_stress CASCADE" \
  -c "ALTER ROLE purrnet SET statement_timeout = '10s'" >/dev/null

DB_ENV=tools/stress/docker.env
if [ "${STRESS_DB:-}" = "pooler" ]; then
  # PgBouncer 1.26.1 in transaction mode, 15 connections to PostgreSQL by default: Supabase's default pool size for
  # compute Nano to Medium (docs: platform/compute-and-disk). Clients beyond it wait at the pooler, as they do there.
  # STRESS_POOL_SIZE=N tries another pool size (the dashboard's "Pool size"); a different size restarts the pooler.
  POOL_SIZE="${STRESS_POOL_SIZE:-15}"
  if running purr-stress-pooler && [ "$(docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' purr-stress-pooler | grep '^DEFAULT_POOL_SIZE=')" != "DEFAULT_POOL_SIZE=$POOL_SIZE" ]; then
    docker rm -f purr-stress-pooler >/dev/null
  fi
  running purr-stress-pooler || { docker rm -f purr-stress-pooler >/dev/null 2>&1 || true; docker run -d --name purr-stress-pooler \
    --network "container:$NET" -e DB_HOST=127.0.0.1 -e DB_USER=purrnet -e DB_PASSWORD=secret -e DB_NAME=purrnet \
    -e AUTH_TYPE=scram-sha-256 -e POOL_MODE=transaction -e "DEFAULT_POOL_SIZE=$POOL_SIZE" -e MAX_CLIENT_CONN=200 -e LISTEN_PORT=6432 \
    edoburu/pgbouncer@sha256:8638aa563607256d3c7440437534195f1066a92b68015d89ae9d6b935b444a6d >/dev/null; }
  i=0
  # PostgreSQL trusts loopback in its image; PgBouncer asks for the password (the containers' default, not a secret).
  until docker exec -e PGPASSWORD=secret purr-stress-db psql -q -h 127.0.0.1 -p 6432 -U purrnet -d purrnet -c "select 1" >/dev/null 2>&1; do
    i=$((i + 1))
    [ "$i" -gt 30 ] && { echo "the pooler did not come up in a minute" >&2; exit 1; }
    sleep 2
  done
  DB_ENV=tools/stress/docker-pooler.env
fi

docker build -q -f tools/stress/Dockerfile -t purr-backend-stress . >/dev/null
mkdir -p .data-stress/linux
STORES=""
# Privileges only for a CPU quota, and then with a cgroup namespace of the container's own (the harness refuses the
# quota otherwise). A run against a deployment (--target) never gets them.
PRIV=""
for arg in "$@"; do
  case "$arg" in
    production | --stores=production | --valkey) STORES="--integration-env $DB_ENV" ;;
    --backend-cpu-quota | --backend-cpu-quota=*) PRIV="--privileged --cgroupns=private" ;;
  esac
done
# Git Bash on Windows: a host path Docker understands, and no rewriting of the container's paths.
HOST_DIR="$(pwd -W 2>/dev/null || pwd)/.data-stress/linux"
export MSYS_NO_PATHCONV=1
# The run folder (the backend's data dir: local sign-in's SQLite) stays on the container's own disk: on the host
# folder every read crossed Docker Desktop's file sharing and counted as backend CPU (about a third of it).
# Only the reports are written to the host; each run's log and CPU profile are copied there after the run.
# shellcheck disable=SC2086
exec docker run --rm $PRIV --network "container:$NET" -v "$HOST_DIR:/out" --entrypoint sh \
  purr-backend-stress -c 'node tools/stress/main.ts --out /out/reports "$@"; rc=$?
for run in .data-stress/*/; do
  [ -d "$run" ] || continue
  mkdir -p "/out/$(basename "$run")"
  for f in backend.log backend.cpuprofile; do [ -f "$run$f" ] && cp "$run$f" "/out/$(basename "$run")/"; done
done
exit $rc' stress "$@" $STORES
