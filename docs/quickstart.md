# Quickstart

The whole arc in order, tier 1 then tier 2. POSIX shells only; on Windows run `.\scripts\dev.ps1` where this says `./scripts/dev.sh`. Each section ends with a check, and you should not start the next one until it passes.

## 1. Clone and configure

```sh
git clone https://github.com/kameshsampath/smart-crowd-counter.git
cd smart-crowd-counter
cp .env.example .env
```

**Check:** `ls .env` prints the file. Defaults come from `.env.example`; edit `.env` only to override.

## 2. Serve the vision model

```sh
lms get qwen/qwen2.5-vl-7b   # ~5.5 GB, downloads only
lms load qwen/qwen2.5-vl-7b  # loads it into the server
lms server start             # OpenAI-compatible API on :1234
```

`lms get` alone is not enough: it downloads the model, and the app needs it loaded and served. Using Ollama instead: `ollama pull qwen2.5vl:7b`, then set `LLM_PROVIDER=ollama` and `AGENT_MODEL=qwen2.5vl:7b` in `.env`.

**Check:** all four lines must be `ok`.

```sh
mise run env-check
```

## 3. Start tier 1

```sh
chmod +x scripts/dev.sh
./scripts/dev.sh
```

RustFS, the bucket bootstrap, the agent and the web app. Leave it running; Ctrl+C stops it.

**Check:** upload `data/session-01.jpg` at http://localhost:3000 and you should see a count near 7 attendees and 1 raised hand within a minute or so. The session map should draw a pin in Bengaluru.

## 4. Start tier 2

Tier 2 is a checkout-only feature: the writer is DuckDB through `uv`, and the web image ships no Python. Stop the compose stack first, then run both services from the checkout in two shells.

```sh
mise run storage-up          # RustFS alone
mise run storage-provision   # buckets and the scoped user
mise run iceberg-enable      # enables the warehouse bucket for the catalog
mise run iceberg-init        # creates crowd.analyses, format v2
```

Then, with `ICEBERG_ENABLED=true` in `.env`:

```sh
mise run agent-dev           # shell one
mise run web-dev             # shell two
```

**Check:** this prints JSON for `crowd.analyses` with `"format_version": 2`. Anything else means the table was not created against this catalog.

```sh
mise run iceberg-state
```

## 5. Give the table something to say

```sh
mise run corpus              # 24 synthetic photos plus manifest.json
mise run corpus-upload       # 20 of them, through the app's own upload route
```

Uploading through the app is the point: `captured_at` and `city` are derived from EXIF and the geocoder at upload, so a file copied into the bucket leaves both null.

**Check:** the script prints its spread; you want more than one day and more than one city.

```text
{ "uploaded": 19, "distinct_days": 4, "distinct_cities": 5 }
```

## 6. Fill the table and read it

Nothing is analysed at upload. Analysis happens on a page load, twelve photos at a time.

**Check:** browse two pages of the dashboard, then this prints per-day totals. No rows means no page was loaded.

```sh
mise run iceberg-report
```

## 7. Ask a question

The dashboard now has an "Ask the history" panel. Ask "how many photos per city" and check that the SQL under the answer names a column from `semantic/crowd.yaml` and ends in `LIMIT`.

**Done.** For what each part does and why, read [analysis-history.md](analysis-history.md), [ask-the-history.md](ask-the-history.md) and [why-apache-iceberg.md](why-apache-iceberg.md).
