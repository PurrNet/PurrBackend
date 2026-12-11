#!/bin/sh
# Adds a network delay to the database traffic of tools/stress/docker.sh's setup, as production's database is 12-14 ms
# away (README, "Latency"): every packet to and from one port on the namespace's loopback waits half the round trip.
# Only that port: Valkey, S3 and the harness's own requests are untouched.
#
#   sh tools/stress/db-latency.sh 13 6432     13 ms round trip on PgBouncer's port (docker-pooler.env)
#   sh tools/stress/db-latency.sh 13 5432     on PostgreSQL's port (docker.env)
#   sh tools/stress/db-latency.sh off
set -eu
export MSYS_NO_PATHCONV=1
NET=purr-stress-net
if [ "${1:-}" = "off" ]; then
  docker run --rm --cap-add NET_ADMIN --network "container:$NET" alpine:3.20 sh -c \
    'apk add -q iproute2-tc >/dev/null 2>&1; tc qdisc del dev lo root 2>/dev/null || true'
  exit 0
fi
RTT_MS="${1:?round trip in ms, or off}"
PORT="${2:?port}"
HALF_US=$((RTT_MS * 500))
docker run --rm --cap-add NET_ADMIN --network "container:$NET" alpine:3.20 sh -c "
  apk add -q iproute2-tc >/dev/null 2>&1
  tc qdisc del dev lo root 2>/dev/null || true
  tc qdisc add dev lo root handle 1: prio bands 4
  tc qdisc add dev lo parent 1:4 handle 40: netem delay ${HALF_US}us
  tc filter add dev lo parent 1: protocol ip prio 1 u32 match ip dport $PORT 0xffff flowid 1:4
  tc filter add dev lo parent 1: protocol ip prio 1 u32 match ip sport $PORT 0xffff flowid 1:4"
echo "database port $PORT: ${RTT_MS} ms round trip"
