FROM ghcr.io/astral-sh/uv:python3.12-bookworm-slim AS builder
WORKDIR /app

COPY agent/pyproject.toml agent/uv.lock agent/README.md agent/.python-version ./
RUN uv sync --frozen --no-install-project --no-dev

COPY agent/src ./src
RUN uv sync --frozen --no-dev --no-editable

FROM ghcr.io/astral-sh/uv:python3.12-bookworm-slim
WORKDIR /app

COPY --from=builder /app/.venv ./.venv
ENV PATH="/app/.venv/bin:$PATH"

# The prompt is a file, not a string in the module, so it has to be copied next to the
# installed package. The package lives in .venv, which is why the path is explicit.
COPY agent/prompts ./prompts
ENV PROMPT_FILE="/app/prompts/crowd-v1.md"

# Vendored Apache Ossie SDK + SQL compiler and the semantic model for /query.
COPY agent/vendor ./vendor
COPY semantic/crowd.yaml ./semantic/crowd.yaml
ENV PYTHONPATH="/app/vendor"
ENV SEMANTIC_MODEL="/app/semantic/crowd.yaml"

EXPOSE 8000
CMD ["uvicorn", "smart_crowd_counter:app", "--host", "0.0.0.0", "--port", "8000"]
