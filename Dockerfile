# Multi-stage Dockerfile for LangGraph.js Agent Service

# Stage 1: Build the application
FROM node:20-bookworm AS builder

# Set working directory
WORKDIR /usr/src/app

# Copy dependency manifests
COPY package*.json ./

# Install all dependencies (including devDependencies for compilation) and build native modules from source
RUN npm ci --build-from-source

# Copy TypeScript configuration and source files
COPY tsconfig.json ./
COPY src/ ./src/

# Compile TypeScript to JavaScript (outputs to dist/)
RUN npm run build

# The knowledge store is a data asset produced by `npm run ingest`, and `tsc`
# only emits compiled JavaScript — it never copies .json/.bin alongside it. The
# runner stage below ships `dist/` and nothing else, so without this step the
# store reaches the builder (via `COPY src/`) and is then dropped on the floor,
# producing an image whose agent boots happily and answers every question with
# an empty vault. Fail the build instead: a missing store is a deploy mistake,
# not a runtime condition worth degrading into.
#
# Kept as two steps on purpose: `&&` and `||` are equal precedence and
# left-associative in sh, so folding the guard and the copies into one chain
# would let a trailing `|| true` swallow the guard's own failure.
RUN test -f src/storage/knowledge-store.json \
 || { echo "ERROR: src/storage/knowledge-store.json is missing. Run 'npm run build && npm run ingest' before deploying."; exit 1; }

# Embeddings are genuinely optional — `retrieveContext` treats BM25 as a
# complete retriever and degrades to it when the vectors are absent.
RUN mkdir -p dist/storage \
 && cp src/storage/knowledge-store.json dist/storage/ \
 && if [ -f src/storage/embeddings.bin ]; then cp src/storage/embeddings.bin dist/storage/; fi

# Prune development dependencies to keep production footprint minimal
RUN npm prune --production

# Stage 2: Production runtime image
FROM node:20-bookworm-slim AS runner

# Set environment to production
ENV NODE_ENV=production
ENV PORT=8080

WORKDIR /usr/src/app

# Copy runtime files and package configuration
COPY --from=builder /usr/src/app/package*.json ./
COPY --from=builder /usr/src/app/node_modules ./node_modules
COPY --from=builder /usr/src/app/dist ./dist

# Expose port 8080 as configured in the AWS terraform settings
EXPOSE 8080

# Start the REST API server by default
CMD ["node", "dist/server.js"]
