"""Smart Crowd Counter analysis agent.

A Google ADK (Agent Development Kit) agent that fetches conference
photos from RustFS, downscales an in-memory copy so vision token
counts stay compact, runs a local vision model, and returns
structured crowd estimates.

The runtime is selected by `LLM_PROVIDER`: `lmstudio` (LM Studio's
OpenAI-compatible server, the default) or `ollama`.
"""

import base64
import contextlib
import io
import json
import logging
import os
import re
from urllib.parse import urlparse

import boto3
from botocore.config import Config
from fastapi import FastAPI
from fastapi.responses import JSONResponse
from google.genai import types
from PIL import Image, ImageOps
from pydantic import BaseModel

from google.adk.agents import LlmAgent
from google.adk.models.lite_llm import LiteLlm
from google.adk.runners import InMemoryRunner

logger = logging.getLogger(__name__)

LLM_PROVIDER = os.environ.get("LLM_PROVIDER", "lmstudio").strip().lower()
# Each runtime names the same family differently: LM Studio uses its catalog id,
# which `lms get` and `lms ls` print; Ollama uses a tag.
DEFAULT_MODELS = {"lmstudio": "qwen/qwen2.5-vl-7b", "ollama": "qwen2.5vl:7b"}
AGENT_MODEL = os.environ.get("AGENT_MODEL") or DEFAULT_MODELS.get(LLM_PROVIDER, "")
OLLAMA_BASE_URL = os.environ.get("OLLAMA_BASE_URL", "http://localhost:11434")
LMSTUDIO_BASE_URL = os.environ.get("LMSTUDIO_BASE_URL", "http://localhost:1234/v1")
LMSTUDIO_API_KEY = os.environ.get("LMSTUDIO_API_KEY", "lm-studio")
OLLAMA_NUM_CTX = int(os.environ.get("OLLAMA_NUM_CTX", "8192"))
MAX_INFERENCE_DIMENSION = int(os.environ.get("MAX_INFERENCE_DIMENSION", "1280"))

os.environ.setdefault("OLLAMA_API_BASE", OLLAMA_BASE_URL)

S3_PHOTOS_BUCKET = os.environ.get("S3_PHOTOS_BUCKET", "snaps")
S3_RESULTS_BUCKET = os.environ.get("S3_RESULTS_BUCKET", "analysis")

INSTRUCTION = """You analyze conference session photos.
Estimate the total number of attendees visible, the number of people
with a raised hand, and write a one-sentence caption for the photo.
Respond with ONLY a bare JSON object, no markdown fences, with keys:
total_attendees, raised_hands, percentage_with_hands_up, caption.
Counts must be non-negative integers or null when they cannot be
estimated. percentage_with_hands_up must be null unless both counts
are known. caption must be a short string or null."""

def resolve_model(provider: str, model: str) -> dict:
    """LiteLLM keyword arguments for the configured local runtime."""
    if provider == "lmstudio":
        # LM Studio serves the OpenAI API; LiteLLM routes the lm_studio/ prefix
        # to it. Context length is a per-model setting in the LM Studio UI.
        return {
            "model": f"lm_studio/{model}",
            "api_base": LMSTUDIO_BASE_URL,
            "api_key": LMSTUDIO_API_KEY,
        }
    if provider == "ollama":
        return {
            "model": f"ollama_chat/{model}",
            "api_base": OLLAMA_BASE_URL,
            "extra_body": {"options": {"num_ctx": OLLAMA_NUM_CTX}},
        }
    raise ValueError(
        f"Unsupported LLM_PROVIDER {provider!r}: use 'lmstudio' or 'ollama'"
    )


root_agent = LlmAgent(
    name="crowd_counter",
    model=LiteLlm(**resolve_model(LLM_PROVIDER, AGENT_MODEL)),
    instruction=INSTRUCTION,
    output_key="analysis",
)

runner = InMemoryRunner(agent=root_agent, app_name="smart-crowd-counter")
app = FastAPI(title="Smart Crowd Counter Agent")


class AnalyzeRequest(BaseModel):
    path: str
    image_base64: str | None = None


JSON_FENCE = re.compile(r"^\s*```(?:json)?\s*|\s*```\s*$")


@contextlib.contextmanager
def _without_aws_profile():
    """Build the client as though no AWS CLI profile were configured.

    `S3_*` holds the credentials for this stack. A shell-level `AWS_PROFILE` that
    names a profile missing from `~/.aws/config` would otherwise make boto3 refuse
    to build a client that already carries explicit keys.
    """
    saved = {
        key: os.environ.pop(key)
        for key in ("AWS_PROFILE", "AWS_DEFAULT_PROFILE")
        if key in os.environ
    }
    try:
        yield
    finally:
        os.environ.update(saved)


def _s3_client():
    raw = os.environ.get("S3_ENDPOINT", "localhost:9000").strip().rstrip("/")
    use_tls_env = os.environ.get("S3_USE_TLS")
    if "://" in raw:
        parsed = urlparse(raw)
        host = parsed.netloc or parsed.path
        secure = (
            use_tls_env.lower() != "false"
            if use_tls_env is not None
            else parsed.scheme.lower() == "https"
        )
    else:
        host = raw
        secure = use_tls_env.lower() != "false" if use_tls_env is not None else False
    access_key = (
        os.environ.get("S3_ACCESS_KEY")
        or os.environ.get("S3_APP_USER")
        or "rustfsadmin"
    )
    secret_key = (
        os.environ.get("S3_SECRET_KEY")
        or os.environ.get("S3_APP_SECRET")
        or "rustfsadmin"
    )
    with _without_aws_profile():
        return boto3.client(
            "s3",
            endpoint_url=f"{'https' if secure else 'http'}://{host}",
            aws_access_key_id=access_key,
            aws_secret_access_key=secret_key,
            region_name=os.environ.get("AWS_REGION", "us-east-1"),
            config=Config(
                # RustFS serves path-style URLs, and it rejects the flexible
                # checksums botocore sends by default: only send when required.
                s3={"addressing_style": "path"},
                signature_version="s3v4",
                request_checksum_calculation="when_required",
                response_checksum_validation="when_required",
            ),
        )


def fetch_photo_from_bucket(path: str) -> bytes:
    client = _s3_client()
    response = client.get_object(Bucket=S3_PHOTOS_BUCKET, Key=path)
    body = response["Body"]
    try:
        return body.read()
    finally:
        body.close()


def prepare_image_for_inference(
    image_bytes: bytes, path: str, max_dim: int = MAX_INFERENCE_DIMENSION
) -> tuple[bytes, str]:
    """Downscale high-resolution camera photos in memory before vision inference.

    Keeping the longest edge <= 1280px reduces Qwen2.5-VL visual patch tokens
    from ~4,100+ down to ~1,000, avoiding 4096-token context overflows and
    cutting local inference latency while leaving the original photo in the
    `snaps` bucket untouched.
    """
    is_png = path.lower().endswith(".png")
    default_mime = "image/png" if is_png else "image/jpeg"
    try:
        with Image.open(io.BytesIO(image_bytes)) as img:
            img = ImageOps.exif_transpose(img)
            width, height = img.size
            if max(width, height) <= max_dim:
                return image_bytes, default_mime
            img.thumbnail((max_dim, max_dim), Image.Resampling.LANCZOS)
            out = io.BytesIO()
            if is_png:
                img.save(out, format="PNG", optimize=True)
                return out.getvalue(), "image/png"
            if img.mode not in ("RGB", "L"):
                img = img.convert("RGB")
            img.save(out, format="JPEG", quality=85, optimize=True)
            return out.getvalue(), "image/jpeg"
    except Exception:
        return image_bytes, default_mime


def parse_analysis(text: str) -> dict:
    try:
        return json.loads(JSON_FENCE.sub("", text.strip()))
    except (ValueError, TypeError):
        return {}


def valid_counts(analysis: dict) -> dict:
    def count(value):
        if isinstance(value, bool) or not isinstance(value, (int, float)):
            return None
        return int(value) if value >= 0 else None

    attendees = count(analysis.get("total_attendees"))
    hands = count(analysis.get("raised_hands"))
    if attendees is not None and hands is not None and hands > attendees:
        hands = None
    caption = analysis.get("caption")
    return {
        "total_attendees": attendees,
        "raised_hands": hands,
        "percentage_with_hands_up": (
            round(hands / attendees * 100, 1)
            if attendees and hands is not None
            else None
        ),
        "caption": caption.strip() if isinstance(caption, str) and caption.strip() else None,
    }


@app.get("/health")
async def health():
    return {
        "status": "ok",
        "provider": LLM_PROVIDER,
        "model": AGENT_MODEL,
        "base_url": LMSTUDIO_BASE_URL if LLM_PROVIDER == "lmstudio" else OLLAMA_BASE_URL,
        "max_inference_dimension": MAX_INFERENCE_DIMENSION,
    }


@app.post("/analyze")
async def analyze(request: AnalyzeRequest):
    if request.image_base64 is not None:
        try:
            raw_image = base64.b64decode(request.image_base64)
        except (ValueError, TypeError):
            return JSONResponse({"error": "invalid base64 image"}, status_code=400)
    else:
        try:
            raw_image = fetch_photo_from_bucket(request.path)
        except Exception as exc:
            logger.error("Failed to fetch %s from bucket %s: %s", request.path, S3_PHOTOS_BUCKET, exc)
            return JSONResponse({"error": "photo not found in storage"}, status_code=404)

    if not raw_image:
        return JSONResponse({"error": "empty image"}, status_code=400)

    image, mime_type = prepare_image_for_inference(raw_image, request.path)

    content = types.Content(
        role="user",
        parts=[
            types.Part.from_bytes(
                data=image,
                mime_type=mime_type,
            ),
            types.Part.from_text(text="Analyze this conference photo."),
        ],
    )
    try:
        session = await runner.session_service.create_session(
            app_name=runner.app_name, user_id="crowd-counter"
        )
        text = ""
        async for event in runner.run_async(
            user_id="crowd-counter",
            session_id=session.id,
            new_message=content,
        ):
            if event.is_final_response() and event.content and event.content.parts:
                text = "".join(part.text or "" for part in event.content.parts)
    except Exception as exc:
        logger.error("Agent model execution failed for %s: %s", request.path, exc)
        return JSONResponse(
            {"error": "the model could not produce a valid analysis"},
            status_code=502,
        )

    analysis = valid_counts(parse_analysis(text))
    if analysis["total_attendees"] is None and analysis["caption"] is None:
        return JSONResponse(
            {"error": "the model could not produce a valid analysis"},
            status_code=502,
        )
    return analysis


def main() -> None:
    import uvicorn
    uvicorn.run(app, host="0.0.0.0", port=int(os.environ.get("PORT", "8000")))
