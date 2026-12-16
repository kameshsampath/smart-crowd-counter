# Quickstart

From clone to your first question on the history, in order.

**Tier 1** starts the whole app from `docker compose up` — upload, analysis, dashboard, map.
**Tier 2** adds the Apache Iceberg table and needs a checkout, because its writer is Python.

Each step ends with a **Done when** check. Do not start the next step until it passes.

> [!NOTE]
> POSIX shells. On Windows, run `.\scripts\dev.ps1` wherever this says `./scripts/dev.sh`.

---

## Tier 1 — the demo

### 1. Clone and configure

```sh
git clone https://github.com/kameshsampath/smart-crowd-counter.git
cd smart-crowd-counter
cp .env.example .env
```

Defaults come from `.env.example`. Edit `.env` only to override.

**Done when** `ls .env` prints the file.

### 2. Serve the vision model

```sh
lms get qwen/qwen2.5-vl-7b   # download, ~5.5 GB
lms load qwen/qwen2.5-vl-7b  # load into the server
lms server start             # OpenAI-compatible API on :1234
```

Download and load are two commands. `lms get` alone leaves you with a model the app cannot call.

> [!TIP]
> Using Ollama instead: `ollama pull qwen2.5vl:7b`, then set `LLM_PROVIDER=ollama` and `AGENT_MODEL=qwen2.5vl:7b` in `.env`. Ollama loads the model on first use, so there is no `lms load` equivalent.

**Done when** all four lines print `ok`:

```sh
mise run env-check
```

### 3. Start the app

```sh
chmod +x scripts/dev.sh
./scripts/dev.sh
```

RustFS, the bucket bootstrap, the agent and the web app. Leave it running; Ctrl+C stops it.

**Done when** you upload [`data/session-01.jpg`](../data/session-01.jpg) at <http://localhost:3000> and see a count near 7 attendees with 1 raised hand, and a map pin in Bengaluru.

### 4. Try the samples

Upload `data/session-01.jpg` through `data/session-04.jpg`, four at a time — the upload limit. Four photos, four map pins.

**Done when** the dashboard shows four cards and the map has four pins.

That is tier 1 complete. Everything below upgrades the same app; tier 1 keeps working throughout.

---

## Tier 2 — durable history

> [!IMPORTANT]
> Stop the compose stack first. The tier-2 writer is DuckDB through `uv`, and the web image ships no Python, so the two services run from the checkout in two shells. `ICEBERG_ENABLED` in a compose run writes nothing.

### 5. Create the table

```sh
mise run storage-up          # RustFS alone
mise run storage-provision   # buckets and the scoped user
mise run iceberg-enable      # enables the warehouse bucket for the catalog
mise run iceberg-init        # creates crowd.analyses, format v2
```

**Done when** this prints `"format_version": 2`:

```sh
mise run iceberg-state
```

### 6. Run both services

Set `ICEBERG_ENABLED=true` in `.env`, then open two shells:

```sh
mise run agent-dev           # shell one
mise run web-dev             # shell two
```

**Done when** <http://localhost:3000> loads and `curl -s localhost:8000/health` answers.

### 7. Give the table something to say

```sh
mise run corpus              # 24 synthetic photos plus manifest.json
mise run corpus-upload       # 20 of them, through the app's own upload route
```

Uploading through the app is the point: `captured_at` and `city` come from EXIF and the geocoder at upload, so a file copied into the bucket leaves both null.

**Done when** the spread shows more than one day and more than one city:

```json
{ "uploaded": 19, "distinct_days": 4, "distinct_cities": 5 }
```

### 8. Fill the table, then read it

Nothing is analysed at upload. Analysis happens on a page load, twelve photos at a time.

**Done when** this returns rows with per-day totals. No rows means no page was loaded yet.

```sh
mise run iceberg-report
```

### 9. Ask a question

The dashboard now has an **Ask the history** panel. Try *how many photos per city*.

**Done when** an answer appears with the SQL underneath it, and that SQL ends in `LIMIT`.

---

## Where next

| Page | What it covers |
|---|---|
| [Analysis history](analysis-history.md) | Each row, batching, and the null partition |
| [Ask the history](ask-the-history.md) | How a question becomes one reviewed `SELECT` |
| [Why Apache Iceberg](why-apache-iceberg.md) | What the table format buys, and when JSON is enough |
| [Costs and limits](costs-and-limits.md) | What the estimates are not |
