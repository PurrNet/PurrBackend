# The egress proxy (src/proxy-main.ts) for the hosting account: Node's standard library only, so no install step.
# It holds the egress public key (from its environment, set by CDK) and nothing else of the backend's; its task role
# reaches only its own ledger table (src/aws/egress-ledger.ts).
FROM node:24.22.3-alpine

ENV NODE_ENV=production
WORKDIR /app
COPY package.json ./
COPY src ./src
USER node
EXPOSE 47614
CMD ["node", "src/proxy-main.ts"]
