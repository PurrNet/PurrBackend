# The backend as deployed: Node runs the .ts files directly, so there is no build step, only the one runtime
# dependency (pg). Settings come from the environment (README, "Configuration"); nothing secret is baked in.
FROM node:24.22.3-alpine

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=47613 \
    PURR_BACKEND_DATA_DIR=/data

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
COPY src ./src

# Not root. The data dir holds only what has no production store yet (local identity's sessions, a fallback
# privacy key); on a machine without a volume it is gone at every deploy.
RUN mkdir -p /data && chown node:node /data
USER node

EXPOSE 47613
CMD ["node", "src/main.ts"]
