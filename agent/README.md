# Smart Crowd Counter — Google ADK Agent

FastAPI service wrapping a Google ADK `LlmAgent` backed by a local LM Studio vision model via LiteLLM (`lm_studio/<AGENT_MODEL>`). `LLM_PROVIDER=ollama` switches the same agent to Ollama (`ollama_chat/<AGENT_MODEL>`).

## Run Locally (with `uv`)

```powershell
cd agent
uv sync

# Defaults: LLM_PROVIDER=lmstudio, AGENT_MODEL=qwen/qwen2.5-vl-7b. The values below
# are the defaults that .env.example ships; get the model with: lms get qwen/qwen2.5-vl-7b
$env:AGENT_MODEL = "qwen/qwen2.5-vl-7b"
$env:LMSTUDIO_BASE_URL = "http://localhost:1234/v1"

uv run smart-crowd-counter-agent
```

## Endpoints

- `GET /health` — Returns `{ "status": "ok", "provider": ..., "model": ..., "base_url": ..., "prompt_version": ... }`
- `POST /analyze` — Accepts `{ "path": "photo.jpg", "image_base64": "..." }` and returns `{ "total_attendees", "raised_hands", "percentage_with_hands_up", "caption", "prompt_version" }`
- `POST /resolve` — Accepts `{ "prompt": "...", "question": "..." }` and returns the model's raw JSON, `{ "query": {...} }` or `{ "refuse": "..." }`. One chat call at temperature 0: the daily-questions prompt travels with the request, and the web app validates the answer against `semantic/crowd.yaml`. A gauge, not an agent loop, so a model never decides what SQL runs

## The prompt

The instructions are not code in this module. They live in [`prompts/crowd-v1.md`](prompts/crowd-v1.md), and the whole file is sent as the instruction, so a comment or a heading in it would reach the model.

The version is the first 12 hex characters of that file's sha256. An edit changes the version with no one to remember a bump. The agent reports it on `/health` and with every analysis, and the app uses it twice: in the analysis cache key (`<prompt_version>/<photo>.json`) and in the stamp on the photo's object metadata. A photo analysed under another version therefore reads as un-analysed, and is re-analysed on demand.

ADK binds the instruction when the agent is built, so a version means its own runner. `runner_for()` keeps one per version in a dict: a prompt edit swaps the agent instead of building one per request, and the file is read on each request, so the edit applies without a restart.

`mise run check-prompt-keys` fails if the prompt stops naming `total_attendees`, `raised_hands`, `percentage_with_hands_up` or `caption`, which `valid_counts()` reads and `lib/crowd.ts` parses on the web side.

In the image, `PROMPT_FILE` points at the copied prompts directory, because an installed package does not sit next to the source tree. A missing prompt stops the service at startup rather than answering with unparsable text.
