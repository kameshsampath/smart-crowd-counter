"""Validate untrusted JSON query intents against an Apache Ossie semantic model.

Defines the Pydantic `SemanticQuery` schema (`Filter`, `OrderBy`, `SemanticQuery`)
and `validate_intent`, which enforces query bounds and closed-vocabulary rules
before SQL compilation.
"""

from __future__ import annotations

import re
from typing import Any, Literal

from ossie import (
    OssieDataset,
    OssieField,
    OssieMetric,
    OssieSemanticModel,
    OssieTimeGranularity,
)
from pydantic import (
    AliasChoices,
    BaseModel,
    ConfigDict,
    Field,
    ValidationError,
    field_validator,
    model_validator,
)

from .semantic import field_named, is_time_field, metric_named, single_dataset

MAX_ROWS = 200
MAX_FILTERS = 4
MAX_DIMENSIONS = 2
MAX_METRICS = 4

ALLOWED_OPS = frozenset({"=", "!=", "<", "<=", ">", ">="})
ALLOWED_TIME_GRANULARITIES = frozenset(
    {
        OssieTimeGranularity.DAY.value,
        OssieTimeGranularity.WEEK.value,
        OssieTimeGranularity.MONTH.value,
    }
)

_DATE = re.compile(r"^\d{4}-\d{2}-\d{2}$")


class QueryRefused(ValueError):
    """Raised when a query cannot be expressed safely over the semantic model."""


class Filter(BaseModel):
    """Single comparison predicate over a declared Ossie dimension."""

    model_config = ConfigDict(frozen=True)

    dimension: str
    op: Literal["=", "!=", "<", "<=", ">", ">="]
    value: str

    @field_validator("value", mode="before")
    @classmethod
    def _clean_value(cls, v: Any) -> str:
        text = str(v if v is not None else "").strip()
        if not text or len(text) > 120:
            raise ValueError("A filter value must be 1 to 120 characters.")
        return text


class OrderBy(BaseModel):
    """Sort specification referencing a metric included in the query."""

    model_config = ConfigDict(frozen=True)

    metric: str
    direction: Literal["asc", "desc"] = "desc"

    @field_validator("direction", mode="before")
    @classmethod
    def _normalize_direction(cls, v: Any) -> Literal["asc", "desc"]:
        return "asc" if v == "asc" else "desc"


class SemanticQuery(BaseModel):
    """Validated semantic query intent ready for deterministic SQL compilation."""

    model_config = ConfigDict(frozen=True, populate_by_name=True)

    metrics: tuple[str, ...]
    dimensions: tuple[str, ...] = ()
    time_granularity: Literal["day", "week", "month"] | None = None
    time_dimension: str | None = None
    filters: tuple[Filter, ...] = ()
    since: str | None = None
    until: str | None = None
    order_by: OrderBy | None = Field(
        default=None, validation_alias=AliasChoices("order_by", "orderBy")
    )
    limit: int = MAX_ROWS

    @field_validator("metrics")
    @classmethod
    def _check_metrics(cls, v: tuple[str, ...]) -> tuple[str, ...]:
        if not v:
            raise ValueError(
                "The question names no metric. Ask for a count, an average, or a total."
            )
        if len(v) > MAX_METRICS:
            raise ValueError(f"At most {MAX_METRICS} metrics per question.")
        if len(set(v)) != len(v):
            raise ValueError("The same metric is listed twice.")
        return v

    @field_validator("dimensions")
    @classmethod
    def _check_dimensions(cls, v: tuple[str, ...]) -> tuple[str, ...]:
        if len(v) > MAX_DIMENSIONS:
            raise ValueError(f"At most {MAX_DIMENSIONS} dimensions per question.")
        if len(set(v)) != len(v):
            raise ValueError("The same dimension is listed twice.")
        return v

    @field_validator("filters")
    @classmethod
    def _check_filters(cls, v: tuple[Filter, ...]) -> tuple[Filter, ...]:
        if len(v) > MAX_FILTERS:
            raise ValueError(f"At most {MAX_FILTERS} filters per question.")
        return v

    @field_validator("time_granularity", mode="before")
    @classmethod
    def _check_granularity(cls, v: Any) -> Any:
        return v if v in ALLOWED_TIME_GRANULARITIES else None

    @field_validator("since", "until", mode="before")
    @classmethod
    def _check_date(cls, v: Any) -> str | None:
        if v is None or v == "":
            return None
        if not isinstance(v, str) or not _DATE.match(v):
            raise ValueError("Date bounds (since/until) must be YYYY-MM-DD.")
        return v

    @field_validator("limit", mode="before")
    @classmethod
    def _clamp_limit(cls, v: Any) -> int:
        if isinstance(v, (int, float)) and not isinstance(v, bool):
            requested = int(v)
            if requested > 0:
                return min(requested, MAX_ROWS)
        return MAX_ROWS

    @model_validator(mode="after")
    def _check_cross_fields(self) -> SemanticQuery:
        if self.since and self.until and self.since > self.until:
            raise ValueError("The date window starts after it ends.")
        if self.order_by is not None and self.order_by.metric not in self.metrics:
            raise ValueError(f"Cannot order by {self.order_by.metric}: it is not in the answer.")
        if self.time_granularity is None and self.time_dimension is not None:
            object.__setattr__(self, "time_dimension", None)
        return self


def require_metric(dataset: OssieDataset, name: Any) -> OssieMetric:
    """Return the declared metric `name` from `dataset`, or raise `QueryRefused`."""
    if isinstance(name, str):
        metric = metric_named(dataset, name)
        if metric is not None:
            return metric
    allowed = ", ".join(m.name for m in (dataset.metrics or ()))
    raise QueryRefused(f'"{name}" is not one of the metrics this model offers: {allowed}')


def require_field(dataset: OssieDataset, name: Any) -> OssieField:
    """Return the declared field `name` from `dataset`, or raise `QueryRefused`."""
    if isinstance(name, str):
        field = field_named(dataset, name)
        if field is not None:
            return field
    allowed = ", ".join(f.name for f in (dataset.fields or ()))
    raise QueryRefused(f'"{name}" is not one of the dimensions this model offers: {allowed}')


def validate_intent(model: OssieSemanticModel, raw: Any) -> SemanticQuery:
    """Validate an untrusted JSON intent against the semantic model's closed vocabulary.

    Uses Pydantic (`SemanticQuery.model_validate`) for structural shape, bounds,
    and date-format checks, then verifies every referenced metric, dimension,
    filter, and time dimension against `model`.

    Args:
        model: Validated single-dataset `OssieSemanticModel` defining the allowed
            metrics and dimensions.
        raw: Untrusted parsed JSON object (typically a `dict` from `--intent`,
            `--intent-file`, or an LLM response) describing the desired query.

    Returns:
        A validated `SemanticQuery` ready to be passed to `compile_query`.

    Raises:
        QueryRefused: If `raw` fails structural validation or references
            undeclared metrics, dimensions, or non-time fields for time grouping.
    """
    if not isinstance(raw, dict):
        raise QueryRefused("The question did not resolve to a JSON object.")

    try:
        query = SemanticQuery.model_validate(raw)
    except ValidationError as exc:
        first_msg = exc.errors()[0]["msg"]
        raise QueryRefused(first_msg) from exc

    dataset = single_dataset(model)
    for name in query.metrics:
        require_metric(dataset, name)
    for name in query.dimensions:
        require_field(dataset, name)

    if query.time_granularity is not None:
        time_field = require_field(dataset, query.time_dimension)
        if not is_time_field(time_field):
            raise QueryRefused(
                f'"{time_field.name}" is not a time dimension, so it cannot be grouped by {query.time_granularity}.'
            )

    for flt in query.filters:
        field = require_field(dataset, flt.dimension)
        if is_time_field(field) and not _DATE.match(flt.value):
            raise QueryRefused(f'"{flt.value}" is not a date (YYYY-MM-DD) for {field.name}.')

    return query
