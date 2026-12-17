"""Compile a validated `SemanticQuery` into read-only SQL and guard execution via `sqlglot`.

Takes a `SemanticQuery` produced by `intent.validate_intent`, allowlist-checks
every YAML expression, emits portable SQL (transpiled via `sqlglot` for target
dialects such as `duckdb` or `postgres`), and verifies the resulting SQL AST is
strictly read-only.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Literal

import sqlglot
from ossie import (
    OssieDataset,
    OssieDefaultAggregation,
    OssieField,
    OssieSemanticModel,
    OssieTimeGranularity,
)
from sqlglot import exp
from sqlglot.errors import ParseError

from .intent import (
    ALLOWED_OPS,
    ALLOWED_TIME_GRANULARITIES,
    MAX_DIMENSIONS,
    MAX_FILTERS,
    MAX_METRICS,
    MAX_ROWS,
    Filter,
    OrderBy,
    QueryRefused,
    SemanticQuery,
    require_field,
    require_metric,
    validate_intent,
)
from .semantic import dataset_source, expression_sql, is_time_field, single_dataset

__all__ = [
    "ALLOWED_AGGREGATES",
    "ALLOWED_OPS",
    "ALLOWED_TIME_GRANULARITIES",
    "MAX_DIMENSIONS",
    "MAX_FILTERS",
    "MAX_METRICS",
    "MAX_ROWS",
    "CompiledQuery",
    "Filter",
    "OrderBy",
    "QueryRefused",
    "SemanticQuery",
    "assert_read_only",
    "checked_expression",
    "compile_query",
    "validate_intent",
]

ALLOWED_AGGREGATES = frozenset(
    {
        OssieDefaultAggregation.COUNT.value,
        OssieDefaultAggregation.AVG.value,
        OssieDefaultAggregation.SUM.value,
        OssieDefaultAggregation.MAX.value,
        OssieDefaultAggregation.MIN.value,
    }
)

_IDENTIFIER = re.compile(r"^[a-z_][a-z0-9_]*$")
_NUMBER = re.compile(r"^-?\d+(\.\d+)?$")
_METRIC_EXPR = re.compile(
    r"^(count|avg|sum|max|min)\(\s*((?:source\.)?\*|[a-z_][a-z0-9_]*|source\.[a-z_][a-z0-9_]*)\s*\)$",
    re.IGNORECASE,
)

_DISALLOWED_AST_NODES = (
    exp.Insert,
    exp.Update,
    exp.Delete,
    exp.Merge,
    exp.Drop,
    exp.Create,
    exp.Alter,
    exp.Copy,
    exp.Command,
    exp.Transaction,
    exp.Commit,
    exp.Rollback,
    exp.Set,
    exp.Pragma,
    exp.Attach,
    exp.Detach,
    exp.TruncateTable,
)


@dataclass(frozen=True)
class CompiledQuery:
    """Compiled read-only SQL together with output column metadata."""

    sql: str
    columns: tuple[str, ...]
    datatypes: tuple[str | None, ...]
    limit: int


def _quote(value: str) -> str:
    return "'" + value.replace("'", "''") + "'"


def checked_expression(expression: str) -> str:
    """Re-verify a metric expression from YAML instead of trusting it blindly.

    Ossie writes source columns as `source.column`. We accept that prefix and strip
    it because the compiled single-dataset query selects directly from the dataset's
    relation where the column name is bare.

    Args:
        expression: Raw SQL metric expression from an `OssieMetric` (for example,
            `"SUM(source.amount)"` or `"COUNT(*)"`).

    Returns:
        Normalized lowercase aggregate expression (for example, `"sum(amount)"` or
        `"count(*)"`).

    Raises:
        QueryRefused: If the expression is not a single allowlisted aggregate over
            one valid column identifier or `*`.
    """
    match = _METRIC_EXPR.match(expression.strip())
    if not match:
        raise QueryRefused(f'"{expression}" is not a single aggregate over one column.')
    aggregate = match.group(1).lower()
    column = re.sub(r"^source\.", "", match.group(2))
    if aggregate not in ALLOWED_AGGREGATES:
        raise QueryRefused(f'"{aggregate}" is not an allowed aggregate.')
    if column != "*" and not _IDENTIFIER.match(column):
        raise QueryRefused(f'"{column}" is not a valid column identifier.')
    return f"{aggregate}({column})"


def _checked_field_column(field: OssieField) -> str:
    sql = expression_sql(field)
    col = re.sub(r"^source\.", "", sql)
    if not _IDENTIFIER.match(col):
        raise QueryRefused(f'Field "{field.name}" expression "{sql}" is not a bare column name.')
    return col


def _time_granularity_expression(granularity: Literal["day", "week", "month"], column: str) -> str:
    if granularity == OssieTimeGranularity.DAY.value:
        return f"CAST({column} AS DATE)"
    return f"date_trunc({_quote(granularity)}, {column})"


def _time_column_for_window(dataset: OssieDataset, query: SemanticQuery) -> str:
    if query.time_dimension:
        return _checked_field_column(require_field(dataset, query.time_dimension))
    time_field = next((f for f in (dataset.fields or ()) if is_time_field(f)), None)
    if time_field is None:
        raise QueryRefused("A date window needs a time dimension in the model.")
    return _checked_field_column(time_field)


def _literal_for(is_time: bool, value: str) -> str:
    if is_time:
        return f"DATE {_quote(value)}"
    if _NUMBER.match(value):
        return value
    return _quote(value)


def compile_query(
    model: OssieSemanticModel, query: SemanticQuery, dialect: str = "duckdb"
) -> CompiledQuery:
    """Compile a validated `SemanticQuery` into one read-only SQL `SELECT` statement.

    Args:
        model: Validated single-dataset `OssieSemanticModel` providing the dataset
            source name and field/metric SQL expressions.
        query: Validated `SemanticQuery` produced by `validate_intent`.
        dialect: Target `sqlglot` SQL dialect (for example, `"duckdb"`, `"postgres"`,
            `"snowflake"`, `"bigquery"`). Defaults to `"duckdb"`.

    Returns:
        A `CompiledQuery` containing the target-dialect SQL string, output column
        names, Ossie datatypes, and effective row limit.

    Raises:
        QueryRefused: If any referenced field or metric is missing from `model` or
            has an expression outside the compiler's allowlist.
    """
    dataset = single_dataset(model)
    select_parts: list[str] = []
    columns: list[str] = []
    datatypes: list[str | None] = []
    group_parts: list[str] = []

    for name in query.dimensions:
        field = require_field(dataset, name)
        col = _checked_field_column(field)
        field_dtype = field.datatype.value if field.datatype is not None else None
        if query.time_granularity and query.time_dimension == name:
            expr = _time_granularity_expression(query.time_granularity, col)
            alias = f"{field.name}_{query.time_granularity}"
            select_parts.append(f"{expr} AS {alias}")
            columns.append(alias)
            datatypes.append(field_dtype)
            group_parts.append(expr)
        else:
            select_parts.append(col if col == field.name else f"{col} AS {field.name}")
            columns.append(field.name)
            datatypes.append(field_dtype)
            group_parts.append(col)

    for name in query.metrics:
        metric = require_metric(dataset, name)
        expr = checked_expression(expression_sql(metric))
        rendered = f"round(CAST({expr} AS NUMERIC), 2)" if expr.startswith("avg(") else expr
        select_parts.append(f"{rendered} AS {metric.name}")
        columns.append(metric.name)
        datatypes.append(metric.datatype.value if metric.datatype is not None else None)

    where_parts: list[str] = []
    for flt in query.filters:
        field = require_field(dataset, flt.dimension)
        col = _checked_field_column(field)
        where_parts.append(f"{col} {flt.op} {_literal_for(is_time_field(field), flt.value)}")

    if query.since:
        where_parts.append(f"{_time_column_for_window(dataset, query)} >= {_quote(query.since)}")
    if query.until:
        where_parts.append(
            f"{_time_column_for_window(dataset, query)} < DATE {_quote(query.until)} + INTERVAL '1 day'"
        )
    if query.time_dimension and query.time_dimension not in query.dimensions:
        time_col = _checked_field_column(require_field(dataset, query.time_dimension))
        where_parts.append(f"{time_col} IS NOT NULL")

    limit = min(max(1, query.limit), MAX_ROWS)
    lines = [
        f"SELECT {', '.join(select_parts)}",
        f"FROM {dataset_source(dataset)}",
    ]
    if where_parts:
        lines.append("WHERE " + "\n  AND ".join(where_parts))
    if group_parts:
        lines.append(f"GROUP BY {', '.join(group_parts)}")
    if query.order_by:
        lines.append(f"ORDER BY {query.order_by.metric} {query.order_by.direction.upper()}")
    lines.append(f"LIMIT {limit}")

    sql = "\n".join(lines)
    if dialect != "duckdb":
        sql = sqlglot.transpile(sql, read="duckdb", write=dialect, pretty=True)[0]

    return CompiledQuery(
        sql=sql,
        columns=tuple(columns),
        datatypes=tuple(datatypes),
        limit=limit,
    )


def assert_read_only(sql: str, dialect: str = "duckdb") -> None:
    """Verify via `sqlglot` AST that `sql` is a single read-only `SELECT` with `LIMIT`.

    Acts as a second line of defence before execution.

    Args:
        sql: SQL statement to check.
        dialect: `sqlglot` dialect used to parse `sql` (defaults to `"duckdb"`).

    Raises:
        QueryRefused: If `sql` fails to parse, contains multiple statements, is not
            a `SELECT`, lacks a `LIMIT` clause, or contains any write/DDL AST node.
    """
    try:
        statements = [s for s in sqlglot.parse(sql, read=dialect) if s is not None]
    except ParseError as exc:
        raise QueryRefused(f"Invalid SQL: {exc}") from exc

    if len(statements) != 1:
        raise QueryRefused("One statement at a time.")

    stmt = statements[0]
    if not isinstance(stmt, exp.Select):
        raise QueryRefused("Only SELECT statements are allowed.")

    if stmt.args.get("limit") is None:
        raise QueryRefused("The statement must end with a LIMIT.")

    for node in stmt.walk():
        if isinstance(node, _DISALLOWED_AST_NODES):
            raise QueryRefused(f'The statement contains "{node.key}", which is not a read.')
