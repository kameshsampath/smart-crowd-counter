# Quickstart

This walks you from a fresh clone to asking a question about your own analysis history. It takes about ten minutes, most of it waiting for a model to download.

There are two halves. The first gets the app running and analysing photos. The second turns on the Apache Iceberg table that keeps every model run, which is what lets you ask questions across all your photos instead of one at a time. You can stop after the first half and have a working app; the second half only adds to it.

Run the steps in order. Each one ends with a line telling you what you should see before moving on.

> [!NOTE]
> These commands are for macOS, Linux and WSL2. On Windows PowerShell, use `.\scripts\dev.ps1` where you see `./scripts/dev.sh`.

---

## Part one: get the app running

### Step A. Clone it and make a config file

```sh
git clone https://github.com/kameshsampath/smart-crowd-counter.git
cd smart-crowd-counter
cp .env.example .env
```

That `.env` is where your settings live. The defaults in it are already correct for the next step, so you only need to edit it if you change something later.

**You should now see** the file exists and has content in it:

```sh
cat .env
```

### Step B. Get a vision model running

The app asks a vision model to look at each photo. That model runs on your machine, not in a cloud, so you need to download it once and keep it serving.

```sh
lms get qwen/qwen2.5-vl-7b   # download it, about 5.5 GB
lms load qwen/qwen2.5-vl-7b  # load it so the server can answer
lms server start             # serve it on port 1234
```

Downloading and loading are separate steps. `lms get` on its own leaves you with a model nothing is serving, which is the most common way to get stuck here.

> [!TIP]
> Prefer Ollama? Run `ollama pull qwen2.5vl:7b`, then set `LLM_PROVIDER=ollama` and `AGENT_MODEL=qwen2.5vl:7b` in `.env`. Ollama loads the model the first time it is asked, so it needs no `lms load`.

**You should now see** four `ok` lines and `env-check: ready`:

```sh
mise run env-check
```

If a line says FAIL, it also tells you the command that fixes it.

### Step C. Start the app

> [!TIP]
> Prebuilt multi-arch images are published on Docker Hub. To skip the local build, run `docker compose pull && docker compose up` instead of `./scripts/dev.sh`.

```sh
chmod +x scripts/dev.sh
./scripts/dev.sh
```

This brings up the object store, the agent and the web app together. Leave it running in that terminal; Ctrl+C stops it later.

**You should now see** the app running at <http://localhost:3000>. Open it and upload `data/session-01.jpg`. After a minute or so you should get a count in the region of 7 people with 1 raised hand, and a map pin over Bengaluru.

The first analysis is slow because the model is reading the image for the first time. Repeat visits are instant, because results are cached.

### Step D. Add a few more photos

The demo folder has eight sample photos, drawn in code rather than photographed, so there are no privacy or licensing questions while you try things out.

Upload `data/session-01.jpg` through `data/session-04.jpg`. The uploader takes four at a time, which is why it is four.

**You should now see** four cards on the dashboard, and four pins on the map.

That is the whole app working. You can stop here and use it. The rest of this page is about keeping a history of every model run, which is optional and only works when you run the app from this checkout rather than from Docker alone.

---

## Part two: keep a queryable history

First, stop the app from part one, because the next half runs differently:

```sh
docker compose down
```

> [!IMPORTANT]
> The history writer uses DuckDB through `uv`, and the web app's Docker image has no Python in it. So this half runs both services from your checkout instead of from containers. Setting `ICEBERG_ENABLED` while running under compose writes nothing at all, silently.

### Step A. Create the history table

```sh
mise run storage-up          # object store on its own
mise run storage-provision   # create the buckets and a scoped user
mise run iceberg-enable      # let the catalog see the warehouse bucket
mise run iceberg-init        # create the crowd.analyses table
```

**You should now see** `"format_version": 2` in the output:

```sh
mise run iceberg-state
```

If the version is something else, the table was not created against this catalog.

### Step B. Run both services from the checkout

Add this line to `.env`:

```sh
ICEBERG_ENABLED=true
```

Then open two terminals, both in this folder:

```sh
mise run agent-dev           # terminal one
mise run web-dev             # terminal two
```

**You should now see** the app at <http://localhost:3000> and a healthy agent:

```sh
curl -s localhost:8000/health
```

> [!TIP]
> `ICEBERG_ENABLED` is read once, when the web app starts. If you change it later, restart `mise run web-dev`. Nothing fails if it is off, which is why it is easy to misdiagnose later.

### Step C. Generate photos worth grouping

A hundred photos is enough for the table to show per-day and per-city groupings. Twenty is not: it is barely a page, and the report comes out flat.

```sh
COUNT=100 mise run corpus    # draw 100 synthetic photos with a manifest
mise run corpus-upload       # upload them through the app's own upload route
```

Uploading them through the app matters. The date and the city on each row come from the photo itself, read at upload time. Copying files straight into the bucket skips that, and every row ends up with no date and no city.

> [!WARNING]
> Each photo costs one model call, and analysis only happens when a page is loaded. A hundred photos is a hundred model calls: minutes on a GPU, and close to an hour on a slow laptop CPU. If you only want to see the table work, use `COUNT=24 mise run corpus` instead. [Costs and limits](costs-and-limits.md) explains what these numbers are worth.

**You should now see** a report of what was uploaded, with more than one day and more than one city:

```json
{ "uploaded": 95, "distinct_days": 4, "distinct_cities": 8 }
```

### Step D. Fill the table, then read it

Nothing is analysed during the upload, so the table is still empty. Analysis happens when the dashboard loads a page of photos.

Open the dashboard and page through a few pages, twelve photos at a time. Then:

```sh
mise run iceberg-report
```

**You should now see** per-day totals, plus a list of any rows that had no date and so fell outside those totals. If you see no rows at all, no page was loaded yet.

### Step E. Ask a question

The dashboard has an **Ask the history** button that opens a panel. It offers a handful of starting questions; pick one, or type your own.

These all work against the current semantic model:

- How many photos per city?
- Average attendees per day of capture
- Which city had the busiest single photo?
- Which prompt version has the worst hands-up rate?
- Average latency by model
- How many photos in total?
- Total attendees by city
- Average attendees by prompt version

The questions are not free-form: the model picks a metric and a dimension from a fixed list in [`semantic/crowd.yaml`](../semantic/crowd.yaml). If you ask something outside that list, it tells you what is missing rather than guessing. [The semantic model](semantic-model.md) explains why it works that way and how to add your own.

**You should now see** a table of results with the SQL that produced it underneath, ending in `LIMIT`. If you get a refusal, try one of the questions above to confirm the model is reachable.

---

## Clean up

To stop everything and delete the photos, the volume and the network, so the next run starts clean:

```sh
mise run teardown
```

## Where next

| Page | What it covers |
|---|---|
| [Analysis history](analysis-history.md) | What each row holds, batching, and the null partition |
| [Ask the history](ask-the-history.md) | How a question becomes one reviewed `SELECT` |
| [Why Apache Iceberg](why-apache-iceberg.md) | What the table format buys, and when JSON is enough |
| [Costs and limits](costs-and-limits.md) | What the estimates are not |
