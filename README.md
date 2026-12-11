# Smart Crowd Counter

[![License](https://img.shields.io/badge/license-Apache--2.0-blue?logo=apache)](LICENSE)
![Node](https://img.shields.io/badge/node-%3E%3D24.14.1-339933?logo=node.js)
![Python](https://img.shields.io/badge/python-%3E%3D3.12-3776AB?logo=python)
![Next.js](https://img.shields.io/badge/Next.js-16-00000?logo=next.js)
![React](https://img.shields.io/badge/React-19-61DAFB?logo=react)
[![Docker](https://img.shields.io/badge/docker-compose-2496ED?logo=docker)](docker-compose.yml)

Upload conference session photos and get estimates of attendee count, raised hands, and a caption for each photo. Everything runs on your own machine: a Google ADK agent calls a local vision model through LM Studio or Ollama, and photos are stored in RustFS. An optional map shows where each photo was taken, using EXIF GPS.

## Run it

Prerequisites:

- [Docker](https://docs.docker.com/engine/install/) with the Compose v2 plugin (`docker compose`, not `docker-compose`).
- A local model server on the host: [LM Studio](https://lmstudio.ai/) (the default; start its Local Server and load a vision model) or [Ollama](https://ollama.com/):

  ```sh
  ollama pull qwen2.5vl:7b   # ~5 GB. Use qwen2.5vl:3b on low-RAM machines (~3.5 GB)
  ```

  Set `LLM_PROVIDER=lmstudio` (default) or `LLM_PROVIDER=ollama`, and point `AGENT_MODEL` at the model id that runtime reports: LM Studio uses its catalog id such as `qwen/qwen2.5-vl-7b`, though it may list the local folder name instead, and Ollama uses tags such as `qwen2.5vl:7b`.

- Only for the manual setup below: [uv](https://docs.astral.sh/uv/) and Node.js 24 LTS (v24.14.1, pinned in `.nvmrc`; `package.json` enforces `>=24.14.1`).

Then run the launcher for your platform:

```bash
# macOS, Linux, WSL2
chmod +x scripts/dev.sh
./scripts/dev.sh
```

```powershell
# Windows PowerShell
.\scripts\dev.ps1
```

Both scripts copy `.env.example` to `.env` on first run, check for Docker and the Compose plugin, warn if the model server is unreachable or does not have the model, then run `docker compose up --build` in the foreground: RustFS, the bucket bootstrap, the agent and the web app. Ctrl+C stops the containers, and the `rustfs-data` volume keeps the photos.

Open http://localhost:3000 and upload a photo.

| Service | URL |
|---|---|
| Web app | http://localhost:3000 |
| Agent health | http://localhost:8000/health |
| RustFS console | http://localhost:9001 (`rustfsadmin` / `rustfsadmin`) |

GPU: RustFS does not use a GPU. Object storage is CPU and I/O bound, so a GPU machine gains nothing there. The GPU matters for the model server. When LM Studio or Ollama runs on the host, its native Windows, Linux, and macOS build uses an NVIDIA GPU (CUDA) or Apple Metal automatically; LM Studio shows GPU offload per layer, and `ollama ps` shows the share. The model server is deliberately not a compose service: Docker Desktop cannot pass a GPU through on macOS, Linux and Windows need `deploy.resources.reservations` plus a matching driver, and on a 16 GB machine a 7B model has to fit inside the Docker VM.

### Manual local setup

If you prefer to start each service yourself:

1. Storage: `mise run storage-up` for RustFS on :9000 (console :9001), then `mise run storage-provision` for the buckets and the scoped user.
2. Agent: `mise run agent-dev`, or `cd agent && uv sync && uv run smart-crowd-counter-agent` with `LLM_PROVIDER`, `AGENT_MODEL` and the `S3_*` values set.
3. Web app: `mise run web-dev`, or `npm ci && npm run dev` with `S3_ENDPOINT`, `S3_ACCESS_KEY`, `S3_SECRET_KEY` and `AGENT_URL` set. See `.env.example`.

## Run with compose directly

The launchers are a convenience; this is what they run.

```sh
git clone https://github.com/kameshsampath/smart-crowd-counter.git
cd smart-crowd-counter
cp .env.example .env
docker compose up --build -d
```

The `storage-init` job waits for the RustFS healthcheck and creates the `snaps` and `analysis` buckets. The app runs on the root credentials by default; for the scoped user, run `mise run storage-iam` and set `S3_APP_USER`/`S3_APP_SECRET`.

The whole stack measured about 0.8 GB inside the Docker VM (RustFS 19 MB, agent 115 MB, web 629 MB), and Docker caps its VM at roughly half the host RAM. The model needs the RAM, and it runs on the host. If you raised the WSL2 memory limit for an earlier version of this stack, lower it again in `%USERPROFILE%\.wslconfig` and apply it with `wsl --shutdown`.

The stack in Docker is the web app, the agent and the object store. The model server stays on the host, and the agent reaches it through the `host-gateway` mapping (built in on Windows and macOS, declared for Linux in `docker-compose.yml`): LM Studio at `:1234/v1` by default, or Ollama at `:11434` when `LLM_PROVIDER=ollama`. `COMPOSE_LMSTUDIO_URL` and `COMPOSE_OLLAMA_URL` override those addresses.

Prefer another store? The app only uses the S3 API, so `S3_ENDPOINT` also accepts community MinIO, SeaweedFS or real AWS; only the RustFS-specific tasks (`storage-iam`) assume this stack.

## Architecture

```mermaid
flowchart LR
    B["Browser"] -->|"HTTP"| W["Next.js web app :3000"]
    W -->|"S3 API"| M["RustFS :9000<br/>snaps + analysis buckets"]
    W -->|"POST /analyze"| A["ADK agent :8000"]
    A -->|"S3 GET photo"| M
    A -->|"lm_studio / ollama_chat"| O["LM Studio :1234<br/>or Ollama :11434"]
    O --> V["vision model<br/>default qwen/qwen2.5-vl-7b"]
```

## API flow

```mermaid
sequenceDiagram
    participant B as Browser
    participant W as Next.js
    participant S as RustFS (S3)
    participant A as ADK agent
    participant O as model server
    B->>W: POST /api/upload (photos)
    W->>S: PUT photo, EXIF GPS as object metadata
    W-->>B: uploaded paths + locationWarning
    B->>W: GET /api/images
    W->>S: list photos, read cached results
    W->>A: POST /analyze (uncached photo paths)
    A->>S: GET photo bytes
    A->>O: vision model call
    O-->>A: JSON: attendees, hands, caption
    A-->>W: analysis
    W->>S: cache result in analysis bucket
    W-->>B: dashboard JSON
```

## Features

- Upload JPG, JPEG, or PNG photos, up to 4 at a time, 3.75 MB and 8000 x 8000 px each. Oversized photos are rejected in the browser before upload.
- Per-photo attendee and raised-hand estimates and a caption, from one vision-model call per photo. Results are cached, so repeat views are free.
- Dashboard with a hands-up donut chart and light and dark themes.
- Session map with GPS pins from EXIF, linked back to the source photo.
- Shared photo library with a confirmed reset flow. A retry token protects cleanup against partial failures.

## GPS and the session map

Map pins come from EXIF GPS in the photo. Converting HEIC to JPG often drops the location. Many converters strip EXIF, and iPhone Share > Options > Location: off removes it on purpose. Check a file directly:

```sh
node scripts/check-gps.mjs path/to/photo.jpg
```

If `gps` is `null`, re-export the photo with location included. Uploads also return a warning ("N of M photos had no GPS location..."), so missing pins are never silent.

## Verify

```sh
npm test
npm run build
```

After `docker compose up` or `scripts/dev.*`, check that the homepage, `/api/file-count`, and a static asset return HTTP 200. Then upload and analyze a real conference photo. First analysis can take tens of seconds on local hardware.

## API routes

| Route | Purpose |
|---|---|
| `POST /api/upload` | Validated upload to the `snaps` bucket (GPS stored as object metadata) |
| `GET /api/images` | Runs crowd and hands-up analysis via the ADK agent (long-running, cached) |
| `GET /api/file-count` | Photo count, no model calls |
| `GET /api/stage-image?path=` | Same-origin image proxy from object storage |
| `POST /api/reset` | Clears the shared photo library (requires confirmation) |
| `GET /api/locations` | GPS-only refresh, no model calls |
| `GET /api/tiles?z=&x=&y=` | Same-origin OpenStreetMap tile proxy |

## Inspecting stored objects

Reset removes both the photo from `snaps` and its cached `<photo>.json` from `analysis`. The analysis cache removal is best-effort, so a failed delete can leave an orphan JSON in `analysis`; the app never shows it, because the photo list comes from `snaps`.

To see what is stored, open the RustFS console at http://localhost:9001 with the root credentials (`rustfsadmin` by default), open the `snaps` bucket and select a photo: the Metadata and Tags panels show `latitude`, `longitude`, `analyzed`, `total_attendees`, `raised_hands`, and `caption`. From the CLI, after `mise run aws-setup` (which points the AWS CLI at RustFS with path-style addressing), `aws s3api head-object --bucket snaps --key <photo>` prints the same.

## Why the code still imports `minio`

The server is RustFS, but the S3 clients are the Apache-2.0 `minio` npm package and the PyPI package of the same name. They speak the S3 API, they are permissively licensed, and replacing them with `@aws-sdk/client-s3` and boto3 would change nothing a user sees. The `check-no-minio` sensor keeps the distinction honest: server, CLI and license references fail the build, the SDK package names do not.

## Costs and limits

- Inference is local and free, but slow. Model choice and GPU availability dominate latency.
- This is a shared demo. All app users see the same photo library, and a confirmed reset deletes it for everyone. Restrict access before use.
- Counts are AI estimates, not attendance records. Totals across photos are not unique attendees, and hands-up percentage is not a general engagement metric.
- Open vision models count crowds less accurately than frontier hosted models. Treat estimates as rough.

## References

- [Google ADK documentation](https://google.github.io/adk-docs/) - the agent framework
- [LM Studio](https://lmstudio.ai/) - local model server and GUI; the default runtime
- [Ollama](https://ollama.com/) - alternative local model runtime
- [RustFS](https://rustfs.com/) - Apache-2.0, S3-compatible object storage
- [LiteLLM](https://docs.litellm.ai/) - model client in the agent; its `lm_studio/` and `ollama_chat/` prefixes route to each runtime
- [AWS CLI](https://aws.amazon.com/cli/) - bucket and object operations against RustFS
- [uv](https://docs.astral.sh/uv/) - Python package and project manager for the agent
- [Next.js](https://nextjs.org/docs) - web framework
- [exifr](https://github.com/MikeKovarik/exifr) - EXIF and GPS parsing
- [sharp](https://sharp.pixelplumbing.com/) - image validation
- [Leaflet](https://leafletjs.com/) and [OpenStreetMap](https://www.openstreetmap.org/) - session map and tiles
- [smart-crowd-counter-demo](https://github.com/kameshsampath/smart-crowd-counter-demo) - the prompt-driven parent repo
- [Apache License 2.0](https://www.apache.org/licenses/LICENSE-2.0) - license text

## License

Apache-2.0. Copyright 2026 Kamesh Sampath. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
