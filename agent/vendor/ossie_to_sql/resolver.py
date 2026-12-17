"""Natural-language name resolver with a 2-turn validator feedback loop.

The LLM never writes SQL and never sees a table name. It reads the metrics and
dimensions declared in the Apache Ossie YAML, picks names into a small JSON
object, and hands that object to `validate_intent` + `compile_query`.

Endpoint resolution works with any OpenAI-compatible server and automatically
detects a running local LM Studio (:1234/v1) or Ollama (:11434/v1) server when
no explicit `OPENAI_BASE_URL` is configured.
"""

from __future__ import annotations

import json
import os
import re
from dataclasses import dataclass
from typing import Any, Callable, Protocol

import httpx
from ossie import OssieAIContextObject, OssieSemanticModel

from .compiler import (
    QueryRefused,
    assert_read_only,
    compile_query,
    validate_intent,
)
from .semantic import is_time_field, single_dataset


@dataclass(frozen=True)
class QueryResult:
    """Rows a caller's own runner returned.

    Declared here rather than imported: this copy ships without `runner.py`, because
    the caller executes against an attached Iceberg catalog, which neither runner in
    the upstream package understands. The shape is the upstream one, and `ask` only
    reads these three attributes off whatever it is handed.
    """

    columns: tuple[str, ...] = ()
    rows: tuple[tuple[Any, ...], ...] = ()
    truncated: bool = False

MAX_TURNS = 2

LMSTUDIO_DEFAULT_URL = "http://localhost:1234/v1"
OLLAMA_DEFAULT_URL = "http://localhost:11434/v1"

_JSON_FENCE = re.compile(r"^```(?:json)?\s*|\s*```$", re.IGNORECASE)

RESOLVE_PROMPT = """You answer questions over a semantic model. You do NOT write SQL and you NEVER mention table names.

Return ONE JSON object, nothing else:
{"metrics": ["<metric name>"], "dimensions": ["<dimension name>"], "time_granularity": "day" | "week" | "month" | null, "time_dimension": "<time dimension name>" | null, "filters": [{"dimension": "<name>", "op": "=" | "!=" | "<" | "<=" | ">" | ">=", "value": "<text or YYYY-MM-DD>"}], "since": "YYYY-MM-DD" | null, "until": "YYYY-MM-DD" | null, "order_by": {"metric": "<metric name>", "direction": "asc" | "desc"} | null, "limit": <positive integer> | null}

Rules:
- Use ONLY the names listed under METRICS and DIMENSIONS. Invent nothing.
- At least 1 metric, at most 4. At most 2 dimensions, at most 4 filters.
- Add a dimension ONLY when the question asks to group or split by it.
- A day, week, or month grouping sets "time_granularity" and "time_dimension", and that time dimension MUST also appear in "dimensions".
- Put date ranges in "since" and "until" (YYYY-MM-DD), not in "filters".
- If the question asks for a metric or attribute not listed below (for example profit, churn, or refunds), return {"refuse": "<one sentence saying what is missing>"}.

Examples:
- "Total revenue by city" -> {"metrics": ["total_revenue"], "dimensions": ["city"]}
- "Daily order count" -> {"metrics": ["order_count"], "dimensions": ["ordered_at"], "time_granularity": "day", "time_dimension": "ordered_at"}
- "Which city had the highest average order value?" -> {"metrics": ["average_order_value"], "dimensions": ["city"], "order_by": {"metric": "average_order_value", "direction": "desc"}}
- "What is our profit margin?" -> {"refuse": "This semantic model does not declare cost or profit metrics."}"""


def _format_ai_context(ctx: str | OssieAIContextObject | None) -> str:
    """Format an Ossie `ai_context` string or object into compact prompt hints."""
    if ctx is None:
        return ""
    if isinstance(ctx, str):
        return ctx.strip()
    parts: list[str] = []
    if ctx.instructions:
        parts.append(ctx.instructions.strip())
    if ctx.synonyms:
        parts.append(f"synonyms: {', '.join(ctx.synonyms)}")
    if ctx.examples:
        parts.append(f"examples: {', '.join(ctx.examples)}")
    return "; ".join(parts)


def build_prompt(model: OssieSemanticModel) -> str:
    """Generate the closed-vocabulary system prompt directly from the Ossie YAML."""
    ds = single_dataset(model)

    def _item_line(
        name: str,
        description: str | None,
        ai_context: str | OssieAIContextObject | None,
        tag: str = "",
    ) -> str:
        desc = (description or "").strip()
        hint = _format_ai_context(ai_context)
        suffix = f" ({hint})" if hint else ""
        return f"- {name}{tag}: {desc}{suffix}"

    metric_lines = "\n".join(
        _item_line(m.name, m.description, m.ai_context) for m in (ds.metrics or ())
    )
    dimension_lines = "\n".join(
        _item_line(f.name, f.description, f.ai_context, tag=" (time)" if is_time_field(f) else "")
        for f in (ds.fields or ())
    )
    context_notes = [
        note
        for note in (_format_ai_context(model.ai_context), _format_ai_context(ds.ai_context))
        if note
    ]
    context_section = (
        "\n\nMODEL CONTEXT:\n" + "\n".join(f"- {n}" for n in context_notes) if context_notes else ""
    )
    return (
        f"{RESOLVE_PROMPT}{context_section}\n\n"
        f"METRICS:\n{metric_lines}\n\n"
        f"DIMENSIONS:\n{dimension_lines}"
    )


@dataclass(frozen=True)
class EndpointConfig:
    """Connection settings for an OpenAI-compatible chat-completions endpoint."""

    provider: str
    base_url: str
    model: str
    api_key: str


@dataclass(frozen=True)
class Resolution:
    """Parsed LLM response containing either a raw intent dict or a refusal reason."""

    query: dict[str, Any] | None = None
    refuse: str | None = None


@dataclass(frozen=True)
class AskOutcome:
    """Final result of answering a natural-language question via the semantic layer."""

    ok: bool
    question: str
    intent: dict[str, Any] | None = None
    sql: str | None = None
    columns: tuple[str, ...] = ()
    datatypes: tuple[str | None, ...] = ()
    rows: tuple[tuple[Any, ...], ...] = ()
    truncated: bool = False
    reason: str | None = None
    turns: int = 0


class Resolver(Protocol):
    """Protocol for translating a natural-language question into a JSON intent."""

    def resolve(self, system_prompt: str, question: str) -> Resolution:
        """Resolve a question against the given semantic-model system prompt."""
        ...


def list_models(base_url: str, api_key: str = "not-needed", timeout: float = 1.5) -> list[str]:
    """Query an OpenAI-compatible `/models` endpoint and return available model IDs."""
    url = base_url.rstrip("/") + "/models"
    headers = {"Authorization": f"Bearer {api_key}"} if api_key else {}
    response = httpx.get(url, headers=headers, timeout=timeout)
    response.raise_for_status()
    payload = response.json()
    entries = payload.get("data", []) if isinstance(payload, dict) else []
    models = [str(item["id"]) for item in entries if isinstance(item, dict) and item.get("id")]
    # Skip embedding-only models when auto-picking a chat model in LM Studio / Ollama.
    chat_models = [m for m in models if "embed" not in m.lower()]
    return chat_models or models


def detect_endpoint(
    env: dict[str, str] | None = None,
    probe: Callable[[str, str], list[str]] | None = None,
) -> EndpointConfig:
    """Resolve an OpenAI-compatible endpoint from env vars or running LM Studio / Ollama.

    Priority:
    1. Explicit `OPENAI_BASE_URL` or `LLM_BASE_URL`
    2. Explicit `LLM_PROVIDER` (`lmstudio` or `ollama`)
    3. Auto-probe local LM Studio (`localhost:1234/v1`), then Ollama (`localhost:11434/v1`)
    """
    environ = env if env is not None else dict(os.environ)
    probe_fn = probe or (lambda url, key: list_models(url, api_key=key))

    explicit_url = (environ.get("OPENAI_BASE_URL") or environ.get("LLM_BASE_URL") or "").strip()
    explicit_model = (environ.get("OPENAI_MODEL") or environ.get("LLM_MODEL") or "").strip()
    explicit_key = (
        environ.get("OPENAI_API_KEY") or environ.get("LLM_API_KEY") or "not-needed"
    ).strip()
    provider = (environ.get("LLM_PROVIDER") or "").strip().lower()

    if explicit_url:
        model_id = explicit_model
        if not model_id:
            models = probe_fn(explicit_url, explicit_key)
            if not models:
                raise RuntimeError(
                    f"No models reported by {explicit_url}/models. Set OPENAI_MODEL explicitly."
                )
            model_id = models[0]
        return EndpointConfig(
            provider=provider or "openai-compatible",
            base_url=explicit_url.rstrip("/"),
            model=model_id,
            api_key=explicit_key,
        )

    candidates: list[tuple[str, str, str]] = []
    if provider == "lmstudio":
        candidates = [("lmstudio", LMSTUDIO_DEFAULT_URL, "lm-studio")]
    elif provider == "ollama":
        candidates = [("ollama", OLLAMA_DEFAULT_URL, "ollama")]
    elif provider:
        raise RuntimeError(
            f'Unknown LLM_PROVIDER "{provider}". Use "lmstudio", "ollama", or set OPENAI_BASE_URL.'
        )
    else:
        candidates = [
            ("lmstudio", LMSTUDIO_DEFAULT_URL, "lm-studio"),
            ("ollama", OLLAMA_DEFAULT_URL, "ollama"),
        ]

    for name, url, default_key in candidates:
        key = explicit_key if explicit_key != "not-needed" else default_key
        try:
            models = probe_fn(url, key)
        except Exception:
            continue
        model_id = explicit_model or (models[0] if models else "")
        if model_id:
            return EndpointConfig(provider=name, base_url=url, model=model_id, api_key=key)

    raise RuntimeError(
        "No OpenAI-compatible LLM server found. Start LM Studio (`lms server start`), "
        "Ollama (`ollama serve`), or set OPENAI_BASE_URL and OPENAI_MODEL."
    )


def parse_json_object(text: str) -> dict[str, Any]:
    """Extract a single JSON object from a model reply, tolerating markdown code fences."""
    cleaned = _JSON_FENCE.sub("", text.strip()).strip()
    try:
        parsed = json.loads(cleaned)
    except json.JSONDecodeError as exc:
        # Fallback: some small models prepend a sentence before the JSON block.
        start = cleaned.find("{")
        end = cleaned.rfind("}")
        if start != -1 and end > start:
            parsed = json.loads(cleaned[start : end + 1])
        else:
            raise ValueError(f"Model did not return valid JSON: {exc}") from exc
    if not isinstance(parsed, dict):
        raise ValueError("Model reply was JSON, but not an object.")
    return parsed


class OpenAICompatResolver:
    """Calls any OpenAI-compatible `/chat/completions` API (LM Studio, Ollama, OpenAI, ...)."""

    def __init__(self, config: EndpointConfig, timeout: float = 30.0) -> None:
        self.config = config
        self.timeout = timeout

    def resolve(self, system_prompt: str, question: str) -> Resolution:
        """Call `/chat/completions` and parse the model's JSON intent or refusal."""
        url = f"{self.config.base_url.rstrip('/')}/chat/completions"
        headers = {
            "Content-Type": "application/json",
            "Authorization": f"Bearer {self.config.api_key}",
        }
        body = {
            "model": self.config.model,
            "temperature": 0,
            "messages": [
                {"role": "system", "content": system_prompt},
                {"role": "user", "content": question},
            ],
        }
        response = httpx.post(url, headers=headers, json=body, timeout=self.timeout)
        response.raise_for_status()
        data = response.json()
        content = data["choices"][0]["message"]["content"] or ""
        parsed = parse_json_object(content)
        if "refuse" in parsed and len(parsed) == 1:
            return Resolution(refuse=str(parsed["refuse"]).strip())
        return Resolution(query=parsed)


def ask(
    question: str,
    model: OssieSemanticModel,
    resolver: Resolver,
    execute: Callable[[str, int], QueryResult],
    max_turns: int = MAX_TURNS,
) -> AskOutcome:
    """Resolve a question, validate, compile, guard, and run it (up to `max_turns`)."""
    base_prompt = build_prompt(model)
    feedback = ""
    last_sql: str | None = None

    for turn in range(1, max_turns + 1):
        prompt = f"{base_prompt}\n\nCORRECTION: {feedback}" if feedback else base_prompt
        try:
            resolution = resolver.resolve(prompt, question)
        except Exception as exc:
            return AskOutcome(ok=False, question=question, reason=str(exc), turns=turn)

        if resolution.refuse:
            return AskOutcome(ok=False, question=question, reason=resolution.refuse, turns=turn)

        try:
            structured = validate_intent(model, resolution.query)
            compiled = compile_query(model, structured)
            assert_read_only(compiled.sql)
            last_sql = compiled.sql
            result = execute(compiled.sql, compiled.limit)
            return AskOutcome(
                ok=True,
                question=question,
                intent=structured.model_dump(exclude_none=True, exclude_defaults=True),
                sql=compiled.sql,
                columns=result.columns,
                datatypes=compiled.datatypes,
                rows=result.rows,
                truncated=result.truncated,
                turns=turn,
            )
        except QueryRefused as exc:
            feedback = str(exc)
            if turn == max_turns:
                return AskOutcome(
                    ok=False,
                    question=question,
                    sql=last_sql,
                    reason=f"Could not turn that into a query over this model. {feedback}",
                    turns=turn,
                )
        except Exception as exc:
            return AskOutcome(
                ok=False,
                question=question,
                sql=last_sql,
                reason=f"Query execution failed: {exc}",
                turns=turn,
            )

    return AskOutcome(
        ok=False, question=question, sql=last_sql, reason="Resolution failed.", turns=max_turns
    )
