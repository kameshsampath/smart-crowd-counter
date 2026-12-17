"""The compile path: validate against the model, compile once, guard before returning.

These are the properties the app used to hold in TypeScript. They live here now because
this is the process that owns the semantic layer, so a regression is caught where it can
be fixed rather than one HTTP hop away.
"""

from __future__ import annotations

import pytest

from ossie_to_sql import (
    MAX_FILTERS,
    MAX_METRICS,
    MAX_ROWS,
    QueryRefused,
    assert_read_only,
    checked_expression,
    compile_query,
    validate_intent,
)


def test_a_metric_expression_must_be_one_aggregate() -> None:
    """The reason a model file cannot inject SQL: the expression is re-checked."""
    assert checked_expression("SUM(source.attendees)") == "sum(attendees)"
    assert checked_expression("COUNT(*)") == "count(*)"


@pytest.mark.parametrize(
    "expression",
    [
        "SUM(attendees) + 1",
        "(SELECT max(attendees) FROM crowd.analyses)",
        "SUM(attendees); DROP TABLE crowd.analyses",
        "array_agg(attendees)",
    ],
)
def test_a_metric_expression_outside_the_allowlist_is_refused(expression: str) -> None:
    with pytest.raises(QueryRefused):
        checked_expression(expression)


def test_a_star_argument_is_only_let_through_for_count() -> None:
    """Documents an upstream gap rather than hiding it.

    `_METRIC_EXPR` lets `*` through for every aggregate, so `SUM(*)` passes the
    allowlist and is then rejected by DuckDB at execution. `COUNT(*)` is the only form
    that is valid SQL. No metric in `semantic/crowd.yaml` uses the others, and this test
    fails if a re-pin ever closes the gap, which is worth knowing.
    """
    assert checked_expression("COUNT(*)") == "count(*)"
    assert checked_expression("SUM(*)") == "sum(*)"  # invalid SQL, accepted here


def test_an_unknown_dimension_is_refused(model) -> None:
    with pytest.raises(QueryRefused):
        validate_intent(model, {"metrics": ["photos"], "dimensions": ["session_id"]})


def test_more_metrics_than_the_limit_is_refused(model) -> None:
    metrics = ["photos", "average_attendees", "total_attendees", "max_attendees", "average_percentage"]
    assert len(metrics) == MAX_METRICS + 1
    with pytest.raises(QueryRefused):
        validate_intent(model, {"metrics": metrics})


def test_more_filters_than_the_limit_is_refused(model) -> None:
    filters = [{"dimension": "city", "op": "=", "value": f"city{i}"} for i in range(MAX_FILTERS + 1)]
    with pytest.raises(QueryRefused):
        validate_intent(model, {"metrics": ["photos"], "filters": filters})


def test_a_window_that_starts_after_it_ends_is_refused(model) -> None:
    with pytest.raises(QueryRefused):
        validate_intent(model, {"metrics": ["photos"], "since": "2026-12-02", "until": "2026-12-01"})


def test_a_time_filter_needs_a_date(model) -> None:
    with pytest.raises(QueryRefused):
        validate_intent(
            model,
            {"metrics": ["photos"], "filters": [{"dimension": "captured_at", "op": "=", "value": "yesterday"}]},
        )


def test_the_limit_is_clamped(model) -> None:
    huge = validate_intent(model, {"metrics": ["photos"], "limit": 10_000})
    assert huge.limit == MAX_ROWS


def test_a_filter_value_is_quoted_not_interpreted(model) -> None:
    """A quote in a value is escaped, so the value stays a value."""
    query = validate_intent(
        model,
        {"metrics": ["photos"], "filters": [{"dimension": "city", "op": "=", "value": "O'Hare"}]},
    )
    compiled = compile_query(model, query)
    assert "'O''Hare'" in compiled.sql


def test_datatypes_travel_with_the_columns(model) -> None:
    """A renderer formats from the model's declared type, not from a name."""
    compiled = compile_query(model, validate_intent(model, {"metrics": ["average_attendees"], "dimensions": ["city"]}))
    assert compiled.columns == ("city", "average_attendees")
    assert compiled.datatypes == ("String", "Float")


@pytest.mark.parametrize(
    "sql",
    [
        "DELETE FROM crowd.analyses",
        "UPDATE crowd.analyses SET city = 'x'",
        "DROP TABLE crowd.analyses",
        "SELECT * FROM crowd.analyses",
        "SELECT * FROM crowd.analyses LIMIT 10; SELECT 1 LIMIT 1",
    ],
)
def test_the_guard_refuses_anything_that_is_not_one_limited_read(sql: str) -> None:
    with pytest.raises(QueryRefused):
        assert_read_only(sql)


def test_the_guard_accepts_what_the_compiler_emits(model) -> None:
    compiled = compile_query(model, validate_intent(model, {"metrics": ["photos"]}))
    assert_read_only(compiled.sql)
