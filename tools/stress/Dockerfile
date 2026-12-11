# The stress harness on Linux (production runs on Linux, on a Fly shared-cpu-1x): the harness and the backend it
# starts, in one container, beside PostgreSQL, S3 and Valkey containers that share its network namespace, so every
# address is 127.0.0.1 and nothing is published to the host. tools/stress/docker.sh runs the whole setup:
#
#   sh tools/stress/docker.sh -- --scenario ramp --stores production --valkey --backend-cpu-quota 6.25
#
# --backend-cpu-quota needs the container --privileged (cgroup v2); docker.sh passes it.
FROM node:24.22.3-bookworm-slim

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts && npm cache clean --force
COPY src ./src
COPY tools/stress ./tools/stress

ENTRYPOINT ["node", "tools/stress/main.ts"]
