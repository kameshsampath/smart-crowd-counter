"""Smart Crowd Counter analysis agent.

A Google ADK (Agent Development Kit) agent that fetches conference
photos from RustFS, downscales an in-memory copy so vision token
counts stay compact, runs a local vision model, and returns
structured crowd estimates.

The runtime is selected by `LLM_PROVIDER`: `lmstudio` (LM Studio's
OpenAI-compatible server, the default) or `ollama`.

The instructions are not code: they live in `agent/prompts/crowd-v1.md`,
and their version is the first 12 hex characters of that file's sha256.
The version travels with every answer, so a result can be traced to the
instructions that produced it, and the app can tell a stale cache from a
current one.
"""

import base64
import contextlib
import hashlib
import io
import json
import logging
import os
import re
import sys
from pathlib import Path
from urllib.parse import urlparse

import boto3
import litellm
from botocore.config import Config
from fastapi import FastAPI
from fastapi.responses import JSONResponse
from google.genai import types
from PIL import Image, ImageOps
from pydantic import BaseModel

# The semantic layer is vendored source, not an installed package: see
# `vendor/README.md` for both pins. Imported before anything else uses it, so a
# missing tree fails at startup rather than on the first question.
VENDOR_DIR = Path(__file__).resolve().parents[2] / "vendor"
if str(VENDOR_DIR) not in sys.path:
    sys.path.insert(0, str(VENDOR_DIR))

from ossie_to_sql import (  # noqa: E402
    MAX_TURNS,
    QueryRefused,
    assert_read_only,
    build_prompt,
    compile_query,
    load_model,
    validate_intent,
)
from ossie_to_sql.resolver import Resolution  # noqa: E402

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

# The prompt is a file in the repository, not a string in this module: reviewable in a
# diff, testable in CI, and present when no bucket is reachable. The image sets
# PROMPT_FILE, because an installed package does not sit next to the source tree.
PROMPT_FILE = Path(
    os.environ.get("PROMPT_FILE")
    or Path(__file__).resolve().parents[2] / "prompts" / "crowd-v1.md"
)


_prompt_cache: tuple[str, str] | None = None


def load_prompt() -> tuple[str, str]:
    """Return the prompt text and its version: the first 12 hex of the file's sha256.

    The whole file is hashed, byte for byte, so an edit changes the version without
    anyone remembering to bump it, and the shell sensor can compute the same value
    with `shasum`. Read on every request: a 500 byte file costs nothing, and a prompt
    edit then applies without a restart.
    """
    global _prompt_cache
    try:
        raw = PROMPT_FILE.read_bytes()
    except OSError as exc:
        raise RuntimeError(
            f"cannot read the vision prompt at {PROMPT_FILE}: set PROMPT_FILE, "
            "or ship agent/prompts/crowd-v1.md with the image"
        ) from exc
    version = hashlib.sha256(raw).hexdigest()[:12]
    if _prompt_cache is None or _prompt_cache[1] != version:
        _prompt_cache = (raw.decode("utf-8").strip(), version)
        logger.info("vision prompt %s is version %s", PROMPT_FILE, version)
    return _prompt_cache


# Fail fast: a service with no prompt would answer with unparsable text.
PROMPT_TEXT, PROMPT_VERSION = load_prompt()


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


_runners: dict[str, InMemoryRunner] = {}


def runner_for(version: str, instruction: str) -> InMemoryRunner:
    """One runner per prompt version.

    ADK binds the instruction when the agent is built, so a new prompt needs a new
    agent. Keeping them in a dict means a prompt edit swaps the agent instead of
    leaking one per request, and a result always names the version that produced it.
    """
    runner = _runners.get(version)
    if runner is None:
        agent = LlmAgent(
            name=f"crowd_counter_{version}",
            model=LiteLlm(**resolve_model(LLM_PROVIDER, AGENT_MODEL)),
            instruction=instruction,
            output_key="analysis",
        )
        runner = InMemoryRunner(agent=agent, app_name="smart-crowd-counter")
        _runners[version] = runner
    return runner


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
        # The prompt in force right now. The app reads this to tell a current cache
        # from a stale one, so a prompt edit reaches photos it has already seen.
        "prompt_version": load_prompt()[1],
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

    try:
        instruction, prompt_version = load_prompt()
    except RuntimeError as exc:
        # The file vanished under a running service: keep answering with the prompt
        # that was loaded at startup rather than failing every photo.
        logger.error("%s", exc)
        instruction, prompt_version = PROMPT_TEXT, PROMPT_VERSION
    runner = runner_for(prompt_version, instruction)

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
    # The version travels with the answer: the app keys the cache by it and stamps it
    # onto the photo, which is what makes a stale result detectable.
    return {**analysis, "prompt_version": prompt_version}


def main() -> None:
    import uvicorn
    uvicorn.run(app, host="0.0.0.0", port=int(os.environ.get("PORT", "8000")))


class ResolveRequest(BaseModel):
    prompt: str
    question: str


@app.post("/resolve")
async def resolve(request: ResolveRequest):
    """One model call that turns a question into the app's structured query.

    A gauge, not an agent loop. The prompt the app sends already carries the closed set
    of metric and dimension names, and the app decides whether the answer uses them; this
    endpoint only reports what the model said. That keeps validation next to the model
    file, where a refusal can name the allowed values, and keeps SQL somewhere a model
    cannot reach it.
    """
    kwargs = resolve_model(LLM_PROVIDER, AGENT_MODEL)
    try:
        response = await litellm.acompletion(
            messages=[
                {"role": "system", "content": request.prompt},
                {"role": "user", "content": request.question},
            ],
            temperature=0,
            **kwargs,
        )
        text = response.choices[0].message.content or ""
    except Exception as exc:  # noqa: BLE001
        logger.error("resolve failed: %s", exc)
        return JSONResponse({"error": "the model could not answer"}, status_code=502)

    parsed = parse_analysis(text)
    if "refuse" in parsed and len(parsed) == 1:
        return {"refuse": str(parsed["refuse"])}
    if not parsed:
        return JSONResponse({"error": "the model did not answer with JSON"}, status_code=502)
    return {"query": parsed}


class QueryRequest(BaseModel):
    question: str
    model_path: str | None = None


class LiteLlmResolver:
    """The vendored resolver's `Resolver` protocol over the model already loaded here.

    One `litellm` call per turn at temperature 0, against the same runtime the vision
    step uses, so asking a question needs no second model resident. The vendored `ask()`
    owns the two-turn loop and the correction it builds from the validator's own
    message; this class only carries the question there and the answer back.
    """

    def __init__(self, kwargs: dict) -> None:
        self.kwargs = kwargs

    def resolve(self, system_prompt: str, question: str) -> Resolution:
        response = litellm.completion(
            messages=[
                {"role": "system", "content": system_prompt},
                {"role": "user", "content": question},
            ],
            temperature=0,
            **self.kwargs,
        )
        text = response.choices[0].message.content or ""
        parsed = parse_analysis(text)
        if not parsed:
            raise ValueError("the model did not answer with JSON")
        if "refuse" in parsed and len(parsed) == 1:
            return Resolution(refuse=str(parsed["refuse"]))
        return Resolution(query=parsed)


def semantic_model_path() -> Path:
    """Where the model lives: SEMANTIC_MODEL, or the repository copy."""
    override = os.environ.get("SEMANTIC_MODEL", "").strip()
    if override:
        return Path(override)
    return Path(__file__).resolve().parents[3] / "semantic" / "crowd.yaml"


@app.post("/query")
def query(request: QueryRequest):
    """Turn a question into one reviewed `SELECT` over the semantic model.

    The model's only job is resolution: pick names out of `semantic/crowd.yaml`. The
    vendored compiler then validates every name against that file, compiles one
    statement, and `assert_read_only` proves it is a single read before it is returned
    with the file's declared types.

    The statement is returned, not executed: the runner that understands an attached
    Iceberg catalog lives in the app (`scripts/iceberg/sql.py`, through `uv`), and
    nothing about a semantic-layer query belongs to this service. A model that never
    sees a table name cannot invent a join, and a compiler that re-checks every name
    cannot be talked into one.
    """
    question = request.question.strip()
    if not 3 <= len(question) <= 500:
        return JSONResponse({"error": "Ask a question of 3 to 500 characters."}, status_code=400)

    try:
        model = load_model(request.model_path or semantic_model_path())
    except (OSError, ValueError) as exc:
        logger.error("semantic model unreadable: %s", exc)
        return JSONResponse({"error": f"the semantic model could not be read: {exc}"}, status_code=500)

    resolver = LiteLlmResolver(resolve_model(LLM_PROVIDER, AGENT_MODEL))
    prompt = build_prompt(model)
    feedback = ""
    last_sql: str | None = None
    # The same loop the app used to run: at most MAX_TURNS attempts, the second carrying
    # the validator's own message, which names the allowed values. `ask()` upstream
    # cannot be used unchanged because it insists on a runner, and this side has none.
    for turn in range(1, MAX_TURNS + 1):
        attempt = f"{prompt}\n\nCORRECTION: {feedback}" if feedback else prompt
        try:
            resolution = resolver.resolve(attempt, question)
        except Exception as exc:  # noqa: BLE001
            logger.error("resolve failed: %s", exc)
            return JSONResponse({"error": "the model could not answer"}, status_code=502)

        if resolution.refuse:
            return {"question": question, "refuse": resolution.refuse}

        try:
            structured = validate_intent(model, resolution.query)
            compiled = compile_query(model, structured)
            # The guard before the statement leaves this process: the app trusts that
            # whatever arrives here is one limited read, and this is what makes that true.
            assert_read_only(compiled.sql)
        except QueryRefused as exc:
            last_sql = getattr(locals().get("compiled"), "sql", last_sql)
            feedback = str(exc)
            if turn == MAX_TURNS:
                return {
                    "question": question,
                    "refuse": f"I could not turn that into a query over this data. {feedback}",
                }
            continue

        return {
            "question": question,
            "sql": compiled.sql,
            "columns": list(compiled.columns),
            "datatypes": list(compiled.datatypes),
            "intent": structured.model_dump(exclude_none=True, exclude_defaults=True),
            "turns": turn,
        }

    return {"question": question, "refuse": "I could not turn that into a query over this data."}
