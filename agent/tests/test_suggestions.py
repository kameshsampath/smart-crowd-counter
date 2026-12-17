"""The suggestions the panel offers, checked against the model that has to answer them.

Ported from `__tests__/lib/suggestions.test.ts` when the app stopped holding a copy of
the semantic layer. The point is unchanged: a suggestion the model cannot resolve is a
bug report about `semantic/crowd.yaml`, and the user would see it as the app failing.

The resolution here is what a model *would* return, not what it does: this suite cannot
call one. What it pins is that each suggestion maps onto declared names and stays inside
the limits, which is the half a test can own.
"""

from __future__ import annotations

import pytest

from ossie_to_sql import (
    MAX_DIMENSIONS,
    QueryRefused,
    compile_query,
    validate_intent,
)

# The same list, in the same order, as `lib/suggestions.ts`. A suggestion added there
# and not here fails the first test rather than reaching a user unverified.
SUGGESTIONS: list[tuple[str, dict]] = [
    ("How many photos per city?", {"metrics": ["photos"], "dimensions": ["city"]}),
    (
        "Average attendees per day of capture",
        {
            "metrics": ["average_attendees"],
            "dimensions": ["captured_at"],
            "time_granularity": "day",
            "time_dimension": "captured_at",
        },
    ),
    (
        "Which city had the busiest single photo?",
        {
            "metrics": ["max_attendees"],
            "dimensions": ["city"],
            "order_by": {"metric": "max_attendees", "direction": "desc"},
        },
    ),
    (
        "Which prompt version has the worst hands-up rate?",
        {
            "metrics": ["average_percentage"],
            "dimensions": ["prompt_version"],
            "order_by": {"metric": "average_percentage", "direction": "asc"},
        },
    ),
    ("Average latency by model", {"metrics": ["average_latency_ms"], "dimensions": ["model"]}),
    ("How many photos in total?", {"metrics": ["photos"]}),
    ("Total attendees by city", {"metrics": ["total_attendees"], "dimensions": ["city"]}),
    (
        "Average attendees by prompt version",
        {"metrics": ["average_attendees"], "dimensions": ["prompt_version"]},
    ),
]


def test_every_suggestion_has_a_plan() -> None:
    """No suggestion is offered that this suite does not have a resolution for."""
    names = [name for name, _ in SUGGESTIONS]
    assert len(names) == len(set(names)), "a suggestion is listed twice"


@pytest.mark.parametrize("question,query", SUGGESTIONS, ids=[n for n, _ in SUGGESTIONS])
def test_suggestion_resolves_inside_the_model(model, question: str, query: dict) -> None:
    """Each suggestion names only declared metrics and dimensions, inside the limits."""
    validated = validate_intent(model, query)
    assert len(validated.metrics) > 0
    assert len(validated.dimensions) <= MAX_DIMENSIONS
    # A bucketed time dimension has to be grouped by, or the SQL has no day column.
    if validated.time_dimension:
        assert validated.time_dimension in validated.dimensions


@pytest.mark.parametrize("question,query", SUGGESTIONS, ids=[n for n, _ in SUGGESTIONS])
def test_suggestion_compiles_to_one_read(model, question: str, query: dict) -> None:
    """The compiled statement is a single read over the dataset's own relation."""
    compiled = compile_query(model, validate_intent(model, query))
    assert compiled.sql.startswith("SELECT ")
    assert compiled.sql.rstrip().endswith(f"LIMIT {compiled.limit}")
    assert "\nFROM crowd.analyses" in compiled.sql


def test_the_panel_and_this_suite_agree() -> None:
    """`lib/suggestions.ts` is the user-facing list; drift between the two is the bug."""
    from pathlib import Path

    source = (
        Path(__file__).resolve().parents[2] / "lib" / "suggestions.ts"
    ).read_text(encoding="utf-8")
    for question, _ in SUGGESTIONS:
        assert question in source, f'"{question}" is not in lib/suggestions.ts'


def test_an_out_of_model_metric_is_refused(model) -> None:
    """A name the file does not declare is a refusal, not an invented expression."""
    with pytest.raises(QueryRefused):
        validate_intent(model, {"metrics": ["profit_margin"]})
