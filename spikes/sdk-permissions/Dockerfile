# Runs the contract tests the way the Factory runs task agents: Linux, non-root user,
# and (at run time) no network at all: the fake API and fake MCP server live in-process.
#   docker build -t factory-spike-sdk .
#   docker run --rm --network none factory-spike-sdk
FROM node:24-bookworm-slim

# git: fixtures and allowlisted commands. bubblewrap + socat: only for the SDK sandbox probe.
RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates bubblewrap socat \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /spike
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY src ./src
COPY test ./test
RUN chown -R node:node /spike

USER node
CMD ["npm", "test"]
