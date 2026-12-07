# SDK contract tests (plan 002, RQ-5): Linux, non-root, and at run time NO network at all.
# The fake Anthropic API and fake MCP server run in-process, so no key, no cost, nothing leaves.
#   docker build -f server/test/agent/contract/Dockerfile -t factory-contract .
#   docker run --rm --network none factory-contract
FROM node:24-bookworm-slim

# git: worktree fixtures and allowlisted commands.
RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json package-lock.json ./
COPY server/package.json server/
COPY web/package.json web/
RUN npm ci --workspace server --include-workspace-root=false --no-audit --no-fund
COPY server/src server/src
COPY server/test server/test
RUN chown -R node:node /app

USER node
WORKDIR /app/server
CMD ["npm", "run", "test:contract"]
