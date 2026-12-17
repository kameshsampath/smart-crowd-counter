FROM node:24-bookworm-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci

FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY . .
RUN npm run build
RUN cp -r .next/static .next/standalone/.next/static && cp -r public .next/standalone/public

# Self-contained Python + DuckDB for optional Apache Iceberg writes and /api/ask queries.
FROM ghcr.io/astral-sh/uv:bookworm-slim AS iceberg
ARG DUCKDB_VERSION=1.5.5
ENV UV_PYTHON_INSTALL_DIR=/opt/python
RUN uv python install 3.12 \
 && uv venv --python 3.12 /opt/iceberg-venv \
 && uv pip install --python /opt/iceberg-venv/bin/python "duckdb==${DUCKDB_VERSION}"

FROM node:24-bookworm-slim AS run
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app/.next/standalone ./
COPY --from=build /app/scripts/iceberg ./scripts/iceberg
COPY --from=iceberg /opt/python /opt/python
COPY --from=iceberg /opt/iceberg-venv /opt/iceberg-venv
ENV ICEBERG_PYTHON="/opt/iceberg-venv/bin/python"
EXPOSE 3000
CMD ["node", "server.js"]
