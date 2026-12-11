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

- `GET /health` — Returns `{ "status": "ok", "provider": ..., "model": ..., "base_url": ... }`
- `POST /analyze` — Accepts `{ "path": "photo.jpg", "image_base64": "..." }` and returns `{ "total_attendees", "raised_hands", "percentage_with_hands_up", "caption" }`
