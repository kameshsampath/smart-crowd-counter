# Quickstart

From clone to your first question on the history, in order.

**Tier 1** starts the whole app from `docker compose up` — upload, analysis, dashboard, map.
**Tier 2** adds the Apache Iceberg table and needs a checkout, because its writer is Python.

Each step ends with a **Done when** check. Do not start the next step until it passes.

> [!NOTE]
> POSIX shells. On Windows, run `.\scripts\dev.ps1` wherever this says `./scripts/dev.sh`.

---

## Tier 1 — the demo

### Step A. Clone and configure

```sh
git clone https://github.com/kameshsampath/smart-crowd-counter.git
cd smart-crowd-counter
cp .env.example .env
```

Defaults come from `.env.example`. Edit `.env` only to override.

**Done when** `ls .env` prints the file.

### Step B. Serve the vision model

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

### Step C. Start the app

```sh
chmod +x scripts/dev.sh
./scripts/dev.sh
```

RustFS, the bucket bootstrap, the agent and the web app. Leave it running; Ctrl+C stops it.

**Done when** you upload [`data/session-01.jpg`](../data/session-01.jpg) at <http://localhost:3000> and see a count near 7 attendees with 1 raised hand, and a map pin in Bengaluru.

### Step D. Try the samples

Upload `data/session-01.jpg` through `data/session-04.jpg`, four at a time — the upload limit. Four photos, four map pins.

**Done when** the dashboard shows four cards and the map has four pins.

That is tier 1 complete. Everything below upgrades the same app; tier 1 keeps working throughout.

---

## Tier 2 — durable history

Stop the compose stack before going further:

```sh
docker compose down
```

> [!IMPORTANT]
> Tier 2 cannot run in the containers. The writer is DuckDB through `uv`, and the web image ships no Python, so both services run from the checkout, in two shells. `ICEBERG_ENABLED` in a compose run writes nothing and reports nothing.

### Step A. Create the table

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

### Step B. Run both services

Set `ICEBERG_ENABLED=true` in `.env`, then open two shells:

```sh
mise run agent-dev           # shell one
mise run web-dev             # shell two
```

**Done when** <http://localhost:3000> loads and `curl -s localhost:8000/health` answers. The table itself is step A's check, and step D proves the writer.

> [!TIP]
> `ICEBERG_ENABLED` is read when the web app starts, not per request, so set it before `mise run web-dev`. If step D shows no new rows, check this first: nothing in the app fails when the flag is off, so a stale `web-dev` looks exactly like a working one.

### Step C. Give the table something to say

```sh
COUNT=100 mise run corpus    # synthetic photos plus manifest.json
mise run corpus-upload       # upload them through the app's own upload route
```

Uploading through the app is the point: `captured_at` and `city` come from EXIF and the geocoder at upload, so a file copied into the bucket leaves both null.

> [!WARNING]
> Every photo costs one model call, and analysis happens on a page load. A hundred photos is a hundred calls: an hour on a slow CPU, minutes on a GPU. `COUNT=24 mise run corpus` gives a quicker demo with the same shape. For what these numbers are worth on a laptop, and how to move to a bigger model, see [Costs and limits](costs-and-limits.md).

**Done when** the spread covers more than one day and more than one city:

```json
{ "uploaded": 95, "distinct_days": 4, "distinct_cities": 8 }
```

### Step D. Fill the table, then read it

Nothing is analysed at upload. Analysis happens on a page load, twelve photos at a time.

**Done when** this returns rows with per-day totals. No rows means no page was loaded yet.

```sh
mise run iceberg-report
```

Pages hold twelve photos, so three pages is thirty-six rows: enough for the report to show real per-day totals.

### Step E. Ask a question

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
